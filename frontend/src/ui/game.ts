import { ApiClient, ApiError, apiErrorMessage } from '../api';
import {
  computeStrokeBBox,
  decodeActionsStream,
  decodeStroke,
  encodeErase,
  encodeStroke,
  isStrokeKind,
  type DecodedActionsStream,
} from '../binary';
import type {
  Action,
  Camera,
  FrameInfo,
  GameMeta,
  Me,
  Stroke,
  ToolState,
} from '../types';
import { CanvasEngine, fitCameraToStrokes } from '../canvas/engine';
import { fitCameraToCrop } from '../canvas/camera';
import { InputController } from '../canvas/input';
import { findTopHit } from '../canvas/hitTest';
import { MuralView } from './mural';
import { PlaybackController } from './playback';
import { SettingsModal } from './settings';
import { Toolbar } from './toolbar';
import { iconMarkup, makeIconButton, makeLabeledButton } from './icons';
import {
  eventToBinding,
  formatBinding,
  loadShortcuts,
  type ShortcutAction,
  type ShortcutMap,
} from './shortcuts';
import { el, formatClock, formatRelativeTime } from './utils';
import { RealtimeClient } from '../realtime';
import { isTransientOutboxError, newOutboxId, retryDelayMs } from '../game/outbox';
import {
  boundsOfStrokes,
  cloneStroke,
  selectStrokesInMarquee,
  transformSelectionStroke,
} from '../game/selection';

export interface GameViewCallbacks {
  onExitToFolder(): void;
  onMuralOpen?(): void;
  onMuralClose?(): void;
}

interface OutboxItem {
  id: string;
  mode: 'action' | 'batch';
  actions: Action[];
  items: Array<{ kind: 0 | 1; payload: Uint8Array }>;
  onFailure?: () => void;
  attempts: number;
}

interface AnimationState {
  startTime: number;
  duration: number;
  fromCam: Camera;
  toCam: Camera;
  fromCutoff: number;
  toCutoff: number;
  suppressedSeqs: Set<number> | null;
  rafId: number;
}

interface SelectionDragState {
  kind: 'move' | 'scale' | 'turn';
  startWorld: { x: number; y: number };
  center: { x: number; y: number };
  startAngle: number;
  startDist: number;
  baseStrokes: Stroke[];
  transformed: Stroke[];
  changed: boolean;
}

const MAX_U32 = 0xffffffff;
const WARNING_TEXT = 'Warning: Unable to save changes to server.';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export class GameView {
  private api: ApiClient;
  private me: Me;
  private gameId: number;
  private callbacks: GameViewCallbacks;

  private container: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private presenceBtn: HTMLButtonElement;
  private presencePopover: HTMLDivElement;
  private presenceOpen = false;
  private titleEl: HTMLSpanElement;
  private titleMuralBtn: HTMLButtonElement;
  private finishTopBtn: HTMLButtonElement;
  private settingsBtn: HTMLButtonElement;
  private isShareViewer = false;
  private overlayRoot: HTMLDivElement;
  private bottomDock: HTMLDivElement;
  private bottomBar: HTMLDivElement;
  private fatalEl: HTMLDivElement;

  private engine: CanvasEngine;
  private input: InputController;
  private toolbar: Toolbar;
  private playback: PlaybackController;
  private mural: MuralView;
  private settings: SettingsModal;

  private tool: ToolState = {
    mode: 'pen',
    color: [35, 35, 40, 255],
    size: 4,
  };

  private meta: GameMeta | null = null;
  private actions: Action[] = [];
  private revision = 0;
  private localUndoRevision: number | null = null;
  private viewingFrameIndex = -1;
  private renderedCutoff = -1;
  private redoStack: Action[][] = [];
  private cameraMode = false;
  private forceFinishMode = false;
  private realtime: RealtimeClient | null = null;
  private realtimeDebounce: number | null = null;
  private syncQueued = false;
  private animation: AnimationState | null = null;

  private outbox: OutboxItem[] = [];
  private outboxProcessing = false;
  private outboxPaused = false;
  private pendingWrites = 0;
  private blockingOp = false;
  private frameStartPromise: Promise<boolean> | null = null;
  private erasingTargets = new Set<number>();
  private shortcuts: ShortcutMap;
  private selectedSeqs = new Set<number>();
  private selectionBounds: [number, number, number, number] | null = null;
  private selectionDrag: SelectionDragState | null = null;
  private marqueeDrag: {
    startSx: number;
    startSy: number;
    currentSx: number;
    currentSy: number;
    append: boolean;
  } | null = null;
  private lastHoverScreen: { x: number; y: number } | null = null;
  private loadingShell: HTMLDivElement | null = null;
  private loadingLabelTimer: number | null = null;
  private loadingLabel: HTMLDivElement | null = null;
  private pendingPickScreen: {
    x: number;
    y: number;
    pointerType: string;
  } | null = null;
  private pickRafId = 0;

  private saveError = false;
  private pollError = false;
  private destroyed = false;
  private loading = false;

  constructor(
    root: HTMLElement,
    api: ApiClient,
    me: Me,
    gameId: number,
    callbacks: GameViewCallbacks,
    shareToken?: string,
  ) {
    this.api = api;
    this.me = me;
    this.gameId = gameId;
    this.callbacks = callbacks;
    this.isShareViewer = !!shareToken;

    root.innerHTML = '';
    this.container = el('div', 'game-view');

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'draw-canvas';
    this.container.appendChild(this.canvas);

    this.shortcuts = loadShortcuts(this.me.id);
    const topLeft = el('div', 'game-top-left top-pill');
    if (!this.isShareViewer) {
      const exitBtn = makeIconButton(
        'user',
        'Your games',
        18,
        'embedded-icon-btn',
      );
      exitBtn.addEventListener('click', () => {
        this.destroy();
        this.callbacks.onExitToFolder();
      });
      topLeft.appendChild(exitBtn);
    }
    this.settingsBtn = makeIconButton(
      'settings',
      'Settings',
      18,
      'embedded-icon-btn',
    );
    this.settingsBtn.addEventListener('click', () => this.openSettings());
    if (!this.isShareViewer) topLeft.appendChild(this.settingsBtn);
    this.titleMuralBtn = makeIconButton(
      'grid',
      'Mural',
      18,
      'embedded-icon-btn',
    );
    this.titleMuralBtn.addEventListener('click', () => this.toggleMural());
    topLeft.appendChild(this.titleMuralBtn);
    this.titleEl = el('span', 'top-title', '');
    topLeft.appendChild(this.titleEl);
    this.container.appendChild(topLeft);

    const topRight = el('div', 'game-top-right');
    this.finishTopBtn = makeLabeledButton(
      'finish',
      'Finish drawing',
      'Finish drawing so others can see it',
      18,
      'tool-btn labeled primary top-finish-btn',
    );
    this.finishTopBtn.addEventListener('click', () => this.enterCameraMode());
    this.finishTopBtn.style.display = 'none';
    topRight.appendChild(this.finishTopBtn);

    this.presenceBtn = el('button', 'presence-chip top-author-btn');
    this.presenceBtn.type = 'button';
    this.presenceBtn.style.display = 'none';
    this.presenceBtn.setAttribute('aria-expanded', 'false');
    this.presenceBtn.addEventListener('click', () => this.togglePresencePopover());
    topRight.appendChild(this.presenceBtn);

    this.presencePopover = el('div', 'presence-popover');
    this.presencePopover.style.display = 'none';
    this.presencePopover.setAttribute('role', 'dialog');
    this.presencePopover.setAttribute('aria-label', 'Current drawing');
    topRight.appendChild(this.presencePopover);
    this.container.appendChild(topRight);

    this.overlayRoot = el('div', 'overlay-root');
    this.container.appendChild(this.overlayRoot);

    this.bottomDock = el('div', 'bottom-dock');
    this.bottomBar = el('div', 'bottom-bar');
    this.bottomDock.appendChild(this.bottomBar);
    this.container.appendChild(this.bottomDock);
    const playbackRoot = el('div', 'playback-root');
    this.bottomBar.appendChild(playbackRoot);

    this.fatalEl = el('div', 'fatal-overlay');
    this.fatalEl.style.display = 'none';
    this.container.appendChild(this.fatalEl);

    root.appendChild(this.container);
    this.showLoadingShell();

    this.engine = new CanvasEngine(this.canvas);
    this.engine.onCameraChange = () => {
      if (this.lastHoverScreen && !this.destroyed) {
        this.handleHover(this.lastHoverScreen.x, this.lastHoverScreen.y);
      }
    };

    this.toolbar = new Toolbar(this.bottomBar, this.tool, {
      onToolChange: (tool) => {
        const prevMode = this.tool.mode;
        this.tool = tool;
        this.clearCanvasCursors();
        this.updateCursorClasses();
        if (this.lastHoverScreen) {
          this.handleHover(this.lastHoverScreen.x, this.lastHoverScreen.y);
        }
        if (tool.mode !== 'select' && (prevMode === 'select' || this.selectedSeqs.size > 0)) {
          this.clearSelection();
        }
      },
      onUndo: () => {
        void this.performUndo();
      },
      onRedo: () => {
        void this.performRedo();
      },
      onCameraFinish: () => {
        void this.finishCameraFrame();
      },
      onCameraFit: () => {
        this.fitCurrentDrawing();
      },
      onBackToDrawing: () => {
        this.cameraMode = false;
        this.forceFinishMode = false;
        this.updateUI();
      },
    }, this.container);

    this.updateViewfinderLayout();
    this.playback = new PlaybackController(playbackRoot, {
      onPrev: () => this.jumpToFrame(this.viewingFrameIndex - 1, true),
      onNext: () => this.jumpToFrame(this.viewingFrameIndex + 1, true),
    });

    this.mural = new MuralView(this.overlayRoot);

    this.settings = new SettingsModal(this.overlayRoot, this.api, {
      refreshMeta: () => this.refreshMeta(),
      onDeleted: () => {
        this.destroy();
        this.callbacks.onExitToFolder();
      },
      onTitleUpdated: (title) => {
        if (this.meta) this.meta.title = title;
        this.titleEl.textContent = title;
      },
      onShortcutsChanged: () => {
        this.shortcuts = loadShortcuts(this.me.id);
        this.applyShortcutHints();
      },
    });

    this.input = new InputController(this.canvas, this.engine, {
      canDraw: () => this.canDrawCanvasNow(),
      getTool: () => this.tool,
      onStrokeStart: () => {
        void this.ensureFrameStarted().then((ok) => {
          if (!ok && !this.destroyed) this.input.cancelActiveStroke();
        });
      },
      onStrokeDone: (stroke) => {
        void this.handleStrokeDone(stroke);
      },
      onCancelStroke: () => {
        void this.abandonEmptyFrame();
      },
      onEraseAt: (wx, wy, radius) => this.handleEraseAt(wx, wy, radius),
      onPickColor: (sx, sy, pointerType) =>
        this.handlePickColor(sx, sy, pointerType),
      onSelectStart: (sx, sy, shift, pointerType) =>
        this.handleSelectStart(sx, sy, shift, pointerType),
      onSelectMove: (sx, sy) => this.handleSelectMove(sx, sy),
      onSelectEnd: () => {
        void this.handleSelectEnd();
      },
      onSelectCancel: () => this.handleSelectCancel(),
      onHover: (sx, sy) => this.handleHover(sx, sy),
      onHoverLeave: () => this.handleHoverLeave(),
    });

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('resize', this.onWindowResize);
    window.addEventListener('beforeunload', this.onBeforeUnload);
    document.addEventListener('pointerdown', this.onDocumentPointerDown);

    this.applyShortcutHints();
    this.updateUI();
    void this.loadInitial();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.animation) cancelAnimationFrame(this.animation.rafId);
    if (this.pickRafId) {
      cancelAnimationFrame(this.pickRafId);
      this.pickRafId = 0;
      this.pendingPickScreen = null;
    }
    if (this.loadingLabelTimer !== null) {
      window.clearTimeout(this.loadingLabelTimer);
      this.loadingLabelTimer = null;
    }
    this.loadingShell?.remove();
    this.loadingShell = null;
    this.loadingLabel?.remove();
    this.loadingLabel = null;
    this.stopRealtime();
    window.removeEventListener('resize', this.onWindowResize);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    document.removeEventListener('pointerdown', this.onDocumentPointerDown);
    this.input.destroy();
    this.toolbar.destroy();
    this.engine.destroy();
    this.settings.destroy();
    this.mural.hide();
    this.container.remove();
  }

  // ---------------------------------------------------------------- startup

  private showLoadingShell(): void {
    if (this.loadingShell || this.destroyed) return;
    this.container.classList.add('game-loading');
    const shell = el('div', 'game-loading-shell');
    shell.setAttribute('aria-hidden', 'true');
    shell.innerHTML = `
      <div class="loading-top-left">
        <span class="loading-pill-icon"></span>
        <span class="loading-pill-bar"></span>
        <span class="loading-pill-icon small"></span>
        <span class="loading-pill-bar short"></span>
      </div>
      <div class="loading-dock-shape">
        <span class="loading-tool-circle"></span>
        <span class="loading-tool-circle"></span>
        <span class="loading-tool-circle"></span>
        <span class="loading-tool-circle"></span>
        <span class="loading-tool-sep"></span>
        <span class="loading-tool-circle wide"></span>
        <span class="loading-tool-bar"></span>
        <span class="loading-tool-circle"></span>
        <span class="loading-tool-circle"></span>
      </div>
    `;
    this.loadingShell = shell;
    this.container.appendChild(shell);
    this.loadingLabelTimer = window.setTimeout(() => {
      this.loadingLabelTimer = null;
      if (!this.loadingShell || this.destroyed) return;
      const label = el('div', 'game-loading-label', 'Loading…');
      label.setAttribute('role', 'status');
      this.loadingLabel = label;
      this.container.appendChild(label);
      requestAnimationFrame(() => {
        if (this.loadingLabel === label) label.classList.add('is-visible');
      });
    }, 650);
  }

  private finishLoading(): void {
    if (this.loadingLabelTimer !== null) {
      window.clearTimeout(this.loadingLabelTimer);
      this.loadingLabelTimer = null;
    }
    this.loadingLabel?.remove();
    this.loadingLabel = null;
    const shell = this.loadingShell;
    if (!shell) {
      this.container.classList.remove('game-loading');
      return;
    }
    this.loadingShell = null;
    this.container.classList.remove('game-loading');
    shell.classList.add('is-leaving');
    window.setTimeout(() => shell.remove(), 260);
  }

  private async loadInitial(): Promise<void> {
    if (this.loading || this.destroyed) return;
    this.loading = true;
    this.fatalEl.style.display = 'none';
    if (!this.meta) this.showLoadingShell();
    try {
      const meta = await this.api.getMeta(this.gameId);
      if (this.destroyed) return;
      const buf = await this.api.getActions(this.gameId, 0, meta.revision);
      if (this.destroyed) return;
      const stream = decodeActionsStream(buf);
      this.actions = [];
      this.redoStack = [];
      this.applyMeta(meta);
      this.applyStreamDirect(stream);
      this.rememberCanvasColors();
      this.recoverCamera();
      this.renderCurrent();
      this.updateUI();
      this.startRealtime();
      this.finishLoading();
    } catch (err) {
      if (this.destroyed) return;
      this.finishLoading();
      this.showFatal(apiErrorMessage(err) || 'Unable to load game');
    } finally {
      this.loading = false;
    }
  }

  private showFatal(message: string): void {
    this.fatalEl.innerHTML = '';
    const card = el('div', 'fatal-card');
    card.appendChild(el('h2', '', 'Could not load this game'));
    card.appendChild(el('p', 'muted-text', message));
    const row = el('div', 'row');
    const retryBtn = el('button', 'tool-btn primary', 'Retry');
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => {
      this.fatalEl.style.display = 'none';
      void this.loadInitial();
    });
    const backBtn = el('button', 'tool-btn', 'Back to Folder');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => {
      this.destroy();
      this.callbacks.onExitToFolder();
    });
    row.appendChild(retryBtn);
    row.appendChild(backBtn);
    card.appendChild(row);
    this.fatalEl.appendChild(card);
    this.fatalEl.style.display = '';
  }

  private startRealtime(): void {
    if (this.realtime) return;
    this.realtime = new RealtimeClient(
      () => this.api.getWebSocketUrl(),
      (event) => {
        if (event.type === 'resync') {
          this.requestServerSync();
          return;
        }
        if (
          event.type === 'game' &&
          event.game_id !== undefined &&
          event.game_id !== this.gameId
        ) {
          return;
        }
        if (
          event.type === 'game' &&
          event.revision !== undefined &&
          event.revision <= this.revision
        ) {
          return;
        }
        this.requestServerSync();
      },
      () => this.requestServerSync(),
    );
    this.realtime.connect();
  }

  private stopRealtime(): void {
    this.realtime?.close();
    this.realtime = null;
    if (this.realtimeDebounce !== null) {
      window.clearTimeout(this.realtimeDebounce);
      this.realtimeDebounce = null;
    }
  }

  private requestServerSync(): void {
    if (this.destroyed) return;
    if (this.realtimeDebounce !== null) {
      window.clearTimeout(this.realtimeDebounce);
    }
    this.realtimeDebounce = window.setTimeout(() => {
      this.realtimeDebounce = null;
      void this.pollInternal(false);
    }, 90);
  }

  private captureViewport(): { x: number; y: number; w: number; h: number } {
    const width = this.engine.width;
    const height = this.engine.height;
    const mobile = width <= 760;
    const side = mobile ? 14 : 24;
    const top = mobile ? 112 : 76;
    const bottom = mobile ? 14 : 24;
    const availW = Math.max(120, width - side * 2);
    const availH = Math.max(90, height - top - bottom);
    const w = Math.min(availW, availH * 1.5);
    const h = w / 1.5;
    return {
      x: (width - w) / 2,
      y: top + (availH - h) / 2,
      w,
      h,
    };
  }

  private updateViewfinderLayout(): void {
    const rect = this.captureViewport();
    const frame = this.container.querySelector<HTMLElement>('.viewfinder-frame');
    if (!frame) return;
    frame.style.left = `${rect.x}px`;
    frame.style.top = `${rect.y}px`;
    frame.style.width = `${rect.w}px`;
    frame.style.height = `${rect.h}px`;
  }

  private onWindowResize = () => {
    this.updateViewfinderLayout();
  };

  // ------------------------------------------------------------- state utils

  private getOpenFrame(): FrameInfo | null {
    if (!this.meta) return null;
    return this.meta.frames.find((f) => f.is_open) ?? null;
  }

  private prevFrameEnd(frame: FrameInfo): number {
    if (!this.meta) return -1;
    const prev = this.meta.frames.find(
      (f) => f.frame_index === frame.frame_index - 1,
    );
    return prev ? prev.end_seq : -1;
  }

  private canPaint(): boolean {
    if (this.api.isViewingAs()) return false;
    return !!this.meta && (this.meta.role === 'painter' || this.me.is_root);
  }

  private isPainterRole(): boolean {
    return !!this.meta && (this.meta.role === 'painter' || this.me.is_root);
  }

  private updateCursorClasses(): void {
    const canDraw = this.canDrawCanvasNow();
    const brush =
      canDraw && (this.tool.mode === 'pen' || this.tool.mode === 'eraser');
    const picker = canDraw && this.tool.mode === 'picker';
    this.canvas.classList.toggle('brush-cursor', brush);
    this.canvas.classList.toggle('picker-cursor', picker);
    this.canvas.classList.toggle(
      'select-cursor',
      canDraw && this.tool.mode === 'select',
    );
    this.canvas.classList.toggle('pan-cursor', !canDraw);
    if (!brush) this.engine.setHoverCursor(null);
    if (!picker) this.engine.setPickerCursor(null);
  }

  private canDrawCanvasNow(): boolean {
    if (!this.meta || !this.canPaint()) return false;
    if (
      this.cameraMode ||
      this.mural.isOpen() ||
      this.blockingOp ||
      this.animation
    ) {
      return false;
    }
    const frames = this.meta.frames;
    const viewingLatest =
      frames.length === 0 || this.viewingFrameIndex === frames.length - 1;
    if (!viewingLatest) return false;
    const open = this.getOpenFrame();
    if (open && open.author_id !== this.me.id) return false;
    return true;
  }

  private isViewingLatest(): boolean {
    if (!this.meta) return false;
    return (
      this.meta.frames.length === 0 ||
      this.viewingFrameIndex === this.meta.frames.length - 1
    );
  }

  private isOwnLatestOpenFrame(): boolean {
    const open = this.getOpenFrame();
    return !!open && open.author_id === this.me.id && this.isViewingLatest();
  }

  private canUndoNow(): boolean {
    if (!this.canDrawCanvasNow() || this.pendingWrites > 0) return false;
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) return false;
    const prevEnd = this.prevFrameEnd(open);
    const lastSeq = this.actions.length - 1;
    if (lastSeq <= prevEnd) return false;
    const last = this.actions[lastSeq];
    return !!last && !last.pending;
  }

  private canRedoNow(): boolean {
    return (
      this.canDrawCanvasNow() &&
      this.pendingWrites === 0 &&
      this.redoStack.length > 0
    );
  }

  private canFinishNow(): boolean {
    if (!this.canDrawCanvasNow() || this.pendingWrites > 0) return false;
    const open = this.getOpenFrame();
    return !!open && open.author_id === this.me.id;
  }

  private canReopenNow(): boolean {
    if (!this.meta || !this.canPaint()) return false;
    if (
      this.cameraMode ||
      this.mural.isOpen() ||
      this.blockingOp ||
      this.animation ||
      this.pendingWrites > 0
    ) {
      return false;
    }
    const frames = this.meta.frames;
    if (frames.length === 0) return false;
    if (this.viewingFrameIndex !== frames.length - 1) return false;
    if (this.getOpenFrame() !== null) return false;
    const latest = frames[frames.length - 1];
    if (latest.is_open) return false;
    return (
      latest.author_id === this.me.id ||
      this.meta.is_host ||
      this.me.is_root
    );
  }

  // Stable UI capability flags: transient network writes / blocking requests
  // must not make buttons visibly flicker disabled/enabled.
  private canUndoUi(): boolean {
    return this.canUndoNow();
  }

  private canRedoUi(): boolean {
    return this.canRedoNow();
  }

  private canReopenUi(): boolean {
    if (
      !this.meta ||
      !this.canPaint() ||
      !this.isViewingLatest() ||
      this.getOpenFrame() !== null
    ) {
      return false;
    }
    const frames = this.meta.frames;
    if (frames.length === 0) return false;
    const latest = frames[frames.length - 1];
    if (latest.is_open) return false;
    return (
      latest.author_id === this.me.id ||
      this.meta.is_host ||
      this.me.is_root
    );
  }

  private computeVisibleStrokes(
    cutoff: number,
    suppressedSeqs?: ReadonlySet<number> | null,
  ): Stroke[] {
    const map = new Map<number, Stroke>();
    for (const action of this.actions) {
      if (action.seq > cutoff) break;
      if (isStrokeKind(action.kind) && action.stroke) {
        if (suppressedSeqs?.has(action.seq)) continue;
        if (action.stroke.seq !== action.seq) action.stroke.seq = action.seq;
        map.set(action.seq, action.stroke);
      } else if (action.kind === 1 && action.targetSeq !== undefined) {
        map.delete(action.targetSeq);
      }
    }
    return Array.from(map.values());
  }

  private computeVisibleStrokeSeqs(cutoff: number): Set<number> {
    const visible = new Set<number>();
    for (const action of this.actions) {
      if (action.seq > cutoff) break;
      if (isStrokeKind(action.kind)) visible.add(action.seq);
      else if (action.kind === 1 && action.targetSeq !== undefined) {
        visible.delete(action.targetSeq);
      }
    }
    return visible;
  }

  private getCurrentCutoff(): number {
    if (!this.meta) return -1;
    const frames = this.meta.frames;
    if (frames.length === 0) return this.actions.length - 1;
    if (this.viewingFrameIndex >= frames.length - 1) {
      return this.actions.length - 1;
    }
    if (this.viewingFrameIndex >= 0) {
      return frames[this.viewingFrameIndex].end_seq;
    }
    return -1;
  }

  private applyMeta(newMeta: GameMeta): void {
    const old = this.meta;
    const oldLen = old ? old.frames.length : 0;
    const wasLatest =
      !old || oldLen === 0
        ? this.viewingFrameIndex === -1
        : this.viewingFrameIndex === oldLen - 1;
    this.meta = newMeta;
    const newLen = newMeta.frames.length;
    if (newLen === 0) {
      this.viewingFrameIndex = -1;
    } else if (wasLatest) {
      this.viewingFrameIndex = newLen - 1;
    } else {
      this.viewingFrameIndex = Math.min(this.viewingFrameIndex, newLen - 1);
    }
    this.titleEl.textContent = newMeta.title;
    if (this.cameraMode) {
      if (this.forceFinishMode) {
        const anyOpen = newMeta.frames.some((f) => f.is_open);
        if (!anyOpen) {
          this.cameraMode = false;
          this.forceFinishMode = false;
        }
      } else {
        const ownOpen = newMeta.frames.some(
          (f) => f.is_open && f.author_id === this.me.id,
        );
        if (!ownOpen) this.cameraMode = false;
      }
    }
  }

  private applyStreamDirect(stream: DecodedActionsStream): void {
    if (stream.truncateTo !== MAX_U32) {
      this.actions = this.actions.filter((a) => a.seq < stream.truncateTo);
      if (stream.revision !== this.localUndoRevision) {
        this.redoStack = [];
      }
    }
    for (const action of stream.actions) {
      if (action.seq < this.actions.length) {
        this.actions[action.seq] = action;
      } else if (action.seq === this.actions.length) {
        this.actions.push(action);
      } else {
        // Gap: leave as-is; fetchActions will detect and do a full reload.
        break;
      }
    }
    this.revision = stream.revision;
    if (this.meta) this.meta.revision = stream.revision;
  }

  private async fetchActions(clientRev: number): Promise<void> {
    const buf = await this.api.getActions(
      this.gameId,
      this.actions.length,
      clientRev,
    );
    const stream = decodeActionsStream(buf);
    const willTruncate = stream.truncateTo !== MAX_U32;
    const baseLen = willTruncate
      ? Math.min(this.actions.length, stream.truncateTo)
      : this.actions.length;
    const firstSeq = stream.actions[0]?.seq;
    const gap =
      (willTruncate && stream.truncateTo > this.actions.length) ||
      (firstSeq !== undefined && firstSeq > baseLen);

    if (gap) {
      const fullBuf = await this.api.getActions(this.gameId, 0, stream.revision);
      const full = decodeActionsStream(fullBuf);
      this.actions = full.actions.slice().sort((a, b) => a.seq - b.seq);
      this.revision = full.revision;
      if (this.meta) this.meta.revision = full.revision;
      this.rememberCanvasColors();
      return;
    }
    this.applyStreamDirect(stream);
    this.rememberCanvasColors();
  }

  private rememberCanvasColors(): void {
    for (const action of this.actions) {
      if (isStrokeKind(action.kind) && action.stroke) {
        this.toolbar.rememberColor(action.stroke.color);
      }
    }
  }

  private cameraForFrame(frame: FrameInfo): Camera {
    return fitCameraToCrop(frame, this.engine.width, this.engine.height);
  }

  private fitCurrentDrawing(): void {
    if (!this.meta) return;
    const visible = this.computeVisibleStrokes(this.getCurrentCutoff());
    if (visible.length > 0) {
      if (this.cameraMode) {
        const view = this.captureViewport();
        const fit = fitCameraToStrokes(visible, view.w, view.h);
        const centerSx = view.x + view.w / 2;
        const centerSy = view.y + view.h / 2;
        this.engine.setCamera({
          x: fit.x - (centerSx - this.engine.width / 2) / fit.zoom,
          y: fit.y - (centerSy - this.engine.height / 2) / fit.zoom,
          zoom: fit.zoom,
        });
      } else {
        this.engine.setCamera(
          fitCameraToStrokes(visible, this.engine.width, this.engine.height),
        );
      }
      return;
    }
    const frame =
      this.viewingFrameIndex >= 0
        ? this.meta.frames[this.viewingFrameIndex]
        : this.meta.frames[this.meta.frames.length - 1];
    if (frame && !frame.is_open) {
      this.engine.setCamera(this.cameraForFrame(frame));
    } else {
      this.engine.setCamera({ x: 0, y: 0, zoom: 1 });
    }
  }

  private recoverCamera(): void {
    const frames = this.meta?.frames ?? [];
    if (frames.length > 0) {
      const latest = frames[frames.length - 1];
      if (!latest.is_open) {
        this.engine.setCamera(this.cameraForFrame(latest));
        return;
      }
      const visible = this.computeVisibleStrokes(this.actions.length - 1);
      if (visible.length > 0) {
        const recent = visible.slice(-30);
        this.engine.setCamera(
          fitCameraToStrokes(recent, this.engine.width, this.engine.height),
        );
        return;
      }
      const prevFinal = [...frames].reverse().find((f) => !f.is_open);
      if (prevFinal) {
        this.engine.setCamera(this.cameraForFrame(prevFinal));
        return;
      }
    }
    this.engine.setCamera({ x: 0, y: 0, zoom: 1 });
  }

  private renderCurrent(): void {
    if (this.destroyed) return;
    if (this.animation) return;
    const cutoff = this.getCurrentCutoff();
    this.renderedCutoff = cutoff;
    this.engine.setStrokes(this.computeVisibleStrokes(cutoff));
  }

  // ------------------------------------------------------------------ UI sync

  private applyShortcutHints(): void {
    const label = (action: ShortcutAction) => formatBinding(this.shortcuts[action]);
    this.toolbar.setShortcutLabels({
      select: label('select'),
      pen: label('pen'),
      eraser: label('eraser'),
      eyedropper: label('eyedropper'),
      color: label('color'),
      size: label('size'),
      undo: label('undo'),
      redo: label('redo'),
      finish: label('finish'),
    });
    this.playback.setShortcutLabels(label('prev'), label('next'));
    this.settingsBtn.title = `Settings (${label('settings')})`;
    this.titleMuralBtn.title = `Mural (${label('mural')})`;
    this.finishTopBtn.title = `Finish drawing so others can see it (${label('finish')})`;
  }

  private updateUI(): void {
    if (this.destroyed) return;
    this.updateCursorClasses();
    if (!this.meta) {
      this.toolbar.setVisible(false);
      this.toolbar.setState({
        cameraMode: false,
        canUndo: false,
        canRedo: false,
        disabled: true,
        cameraDisabled: true,
      });
      this.playback.setCompact(false);
      this.playback.setVisible(false);
      this.bottomDock.style.display = 'none';
      this.settingsBtn.style.display = 'none';
      this.titleMuralBtn.disabled = true;
      this.finishTopBtn.style.display = 'none';
      this.bottomBar.classList.remove('camera-mode');
      this.bottomDock.classList.remove('has-drawing-tools');
      this.bottomBar.classList.remove('has-drawing-tools');
      this.closePresencePopover();
      this.presenceBtn.style.display = 'none';
      return;
    }
    const meta = this.meta;
    this.bottomDock.style.display = '';
    const open = this.getOpenFrame();
    const viewingLatest =
      meta.frames.length === 0 ||
      this.viewingFrameIndex === meta.frames.length - 1;
    const showFinishTop =
      !this.cameraMode &&
      !this.isShareViewer &&
      viewingLatest &&
      !!open &&
      open.author_id === this.me.id &&
      this.canPaint();
    const showSettings = !this.cameraMode && !this.isShareViewer;
    const drawingAvailable =
      !this.cameraMode &&
      this.isPainterRole() &&
      viewingLatest &&
      (!open || open.author_id === this.me.id) &&
      !this.mural.isOpen();
    this.toolbar.setVisible(this.cameraMode || drawingAvailable);
    this.toolbar.setState({
      cameraMode: this.cameraMode,
      canUndo: this.canUndoUi(),
      canRedo: this.canRedoUi(),
      disabled: this.api.isViewingAs(),
      cameraDisabled: this.pendingWrites > 0 || this.blockingOp,
    });
    this.finishTopBtn.style.display = showFinishTop ? '' : 'none';
    this.finishTopBtn.disabled = false;
    this.settingsBtn.style.display = showSettings ? '' : 'none';
    this.titleMuralBtn.disabled = this.cameraMode;
    this.bottomBar.classList.toggle('camera-mode', this.cameraMode);
    this.playback.setVisible(!this.cameraMode);
    const drawingControlsVisible = !this.cameraMode && drawingAvailable;
    this.bottomDock.classList.toggle('has-drawing-tools', drawingControlsVisible);
    this.bottomBar.classList.toggle('has-drawing-tools', drawingControlsVisible);
    this.playback.setCompact(drawingControlsVisible);
    this.playback.update({
      currentIndex: this.viewingFrameIndex,
      totalFrames: meta.frames.length,
      disabled: this.cameraMode,
    });
    this.updatePresence();
    if (
      this.tool.mode === 'select' &&
      this.selectedSeqs.size > 0 &&
      !this.selectionDrag &&
      !this.marqueeDrag
    ) {
      this.updateSelectionOverlay();
    }
    if (
      this.syncQueued &&
      this.pendingWrites === 0 &&
      !this.blockingOp &&
      !this.frameStartPromise &&
      !this.input.isActivelyDrawing() &&
      !this.animation
    ) {
      this.syncQueued = false;
      this.requestServerSync();
    }
  }

  private getViewedFrame(): FrameInfo | null {
    const meta = this.meta;
    if (!meta || meta.frames.length === 0) return null;
    const index =
      this.viewingFrameIndex >= 0 && this.viewingFrameIndex < meta.frames.length
        ? this.viewingFrameIndex
        : meta.frames.length - 1;
    return meta.frames[index] ?? null;
  }

  private presenceOpenTarget(): FrameInfo | null {
    return this.isViewingLatest() ? this.getOpenFrame() : null;
  }

  private presenceFinishedTarget(): FrameInfo | null {
    if (this.presenceOpenTarget()) return null;
    return this.getViewedFrame();
  }

  private updatePresence(): void {
    if (this.destroyed) return;
    const open = this.presenceOpenTarget();
    const frame = this.presenceFinishedTarget();
    const ownDrawableFrame =
      !!open &&
      open.author_id === this.me.id &&
      this.canPaint() &&
      this.isViewingLatest();
    if (this.cameraMode || this.mural.isOpen() || ownDrawableFrame) {
      this.presenceBtn.style.display = 'none';
      this.presenceBtn.innerHTML = '';
      this.closePresencePopover();
      return;
    }
    if (!open && !frame) {
      this.presenceBtn.style.display = 'none';
      this.presenceBtn.innerHTML = '';
      this.closePresencePopover();
      return;
    }
    this.presenceBtn.innerHTML = '';
    const icon = el('span', 'presence-icon');
    icon.innerHTML = iconMarkup(open ? 'pen' : 'drawing', 14);
    const chevron = el('span', 'presence-chevron');
    chevron.innerHTML = iconMarkup('chevron-down', 13);
    this.presenceBtn.appendChild(icon);
    if (open) {
      this.presenceBtn.appendChild(
        el('span', 'presence-name', open.author_username),
      );
      this.presenceBtn.appendChild(el('span', 'presence-verb', ' is drawing'));
      this.presenceBtn.title = `${open.author_username} is drawing`;
    } else if (frame) {
      this.presenceBtn.appendChild(el('span', 'presence-prefix', 'Drawn by '));
      this.presenceBtn.appendChild(
        el('span', 'presence-name', frame.author_username),
      );
      this.presenceBtn.title = `Drawn by ${frame.author_username}`;
    }
    this.presenceBtn.appendChild(chevron);
    this.presenceBtn.style.display = '';
    this.presenceBtn.setAttribute('aria-expanded', String(this.presenceOpen));
    if (this.presenceOpen) this.renderPresencePopover();
  }

  private togglePresencePopover(): void {
    if (this.cameraMode || this.mural.isOpen()) return;
    const open = this.presenceOpenTarget();
    const ownDrawable =
      !!open &&
      open.author_id === this.me.id &&
      this.canPaint() &&
      this.isViewingLatest();
    if (ownDrawable) return;
    if (!open && !this.presenceFinishedTarget()) return;
    this.presenceOpen = !this.presenceOpen;
    this.presenceBtn.setAttribute('aria-expanded', String(this.presenceOpen));
    if (this.presenceOpen) this.renderPresencePopover();
    else this.presencePopover.style.display = 'none';
  }

  private closePresencePopover(): void {
    this.presenceOpen = false;
    this.presencePopover.style.display = 'none';
    this.presencePopover.innerHTML = '';
    this.presenceBtn.setAttribute('aria-expanded', 'false');
  }

  private onDocumentPointerDown = (e: PointerEvent) => {
    if (!this.presenceOpen) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (
      this.presencePopover.contains(target) ||
      this.presenceBtn.contains(target)
    ) {
      return;
    }
    this.closePresencePopover();
  };

  private renderPresencePopover(): void {
    this.presencePopover.innerHTML = '';
    const open = this.presenceOpenTarget();
    const frame = this.presenceFinishedTarget();
    if (!open && !frame) return;
    const author = open ? open.author_username : frame!.author_username;
    const head = el('div', 'presence-popover-head');
    const title = el('div', 'presence-popover-title');
    const icon = el('span', 'presence-icon');
    icon.innerHTML = iconMarkup(open ? 'pen' : 'drawing', 15);
    title.appendChild(icon);
    title.appendChild(
      el(
        'span',
        '',
        open ? `${author} is drawing` : `Drawn by ${author}`,
      ),
    );
    head.appendChild(title);
    const closeBtn = makeIconButton('close', 'Close', 16, 'icon-btn');
    closeBtn.addEventListener('click', () => this.closePresencePopover());
    head.appendChild(closeBtn);
    this.presencePopover.appendChild(head);

    const details = el('div', 'presence-details');
    const addRow = (label: string, value: string) => {
      const row = el('div', 'presence-detail-row');
      row.appendChild(el('span', 'presence-detail-label', label));
      row.appendChild(el('span', 'presence-detail-value', value));
      details.appendChild(row);
    };
    if (open) {
      const started = open.started_at > 0 ? open.started_at : open.updated_at;
      addRow('Started', `${formatRelativeTime(started)} (${formatClock(started)})`);
      addRow(
        'Last update',
        `${formatRelativeTime(open.updated_at)} (${formatClock(open.updated_at)})`,
      );
    } else if (frame) {
      const started = frame.started_at > 0 ? frame.started_at : frame.updated_at;
      addRow('Started', `${formatRelativeTime(started)} (${formatClock(started)})`);
      addRow(
        'Drawn',
        `${formatRelativeTime(frame.updated_at)} (${formatClock(frame.updated_at)})`,
      );
    }
    this.presencePopover.appendChild(details);

    if (open) {
      if (this.canPaint() && this.meta && (this.meta.is_host || this.me.is_root)) {
        const forceBtn = makeLabeledButton(
          'camera',
          'Frame and finish',
          'Adjust the viewfinder before finishing this drawing',
          16,
          'tool-btn danger labeled presence-force-btn',
        );
        forceBtn.addEventListener('click', () => {
          this.enterForceFinishMode();
        });
        this.presencePopover.appendChild(forceBtn);
      } else {
        this.presencePopover.appendChild(
          el(
            'div',
            'muted-text presence-note',
            'Drawing is locked until it is finished.',
          ),
        );
      }
    } else if (this.canReopenUi()) {
      const editBtn = makeLabeledButton(
        'pen',
        'Edit last drawing',
        'Edit the last drawing',
        16,
        'tool-btn primary labeled presence-edit-btn',
      );
      editBtn.disabled = !this.canReopenNow();
      editBtn.addEventListener('click', () => {
        this.closePresencePopover();
        void this.performReopen();
      });
      this.presencePopover.appendChild(editBtn);
    }
    this.presencePopover.style.display = '';
  }

  private updateWarning(): void {
    if (this.outboxPaused) {
      this.toolbar.setWarning('Changes are waiting to be saved.', {
        retry: () => this.retryOutbox(),
        discard: () => this.discardOutbox(),
      });
      return;
    }
    this.toolbar.setWarning(
      this.saveError || this.pollError ? WARNING_TEXT : null,
    );
  }

  private onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (this.pendingWrites > 0 || this.outbox.length > 0 || this.outboxPaused) {
      e.preventDefault();
      e.returnValue = '';
    }
  };

  // --------------------------------------------------------------- networking

  private async pollInternal(force = false): Promise<void> {
    if (this.destroyed || !this.meta) return;
    if (this.pendingWrites > 0 || this.blockingOp || this.frameStartPromise) {
      this.syncQueued = true;
      return;
    }
    if (
      !force &&
      (this.input.isActivelyDrawing() || this.animation !== null)
    ) {
      this.syncQueued = true;
      return;
    }
    this.syncQueued = false;
    try {
      const oldRevision = this.revision;
      const newMeta = await this.api.getMeta(this.gameId);
      if (this.destroyed) return;
      this.pollError = false;
      this.updateWarning();
      this.applyMeta(newMeta);
      if (newMeta.revision !== oldRevision) {
        await this.fetchActions(oldRevision);
        if (this.destroyed) return;
      }
      this.renderCurrent();
      this.updateUI();
    } catch {
      if (this.destroyed) return;
      this.pollError = true;
      this.updateWarning();
    }
  }

  async refreshMeta(): Promise<GameMeta | null> {
    if (this.destroyed) return null;
    try {
      const oldRevision = this.revision;
      const newMeta = await this.api.getMeta(this.gameId);
      if (this.destroyed) return null;
      this.pollError = false;
      this.updateWarning();
      this.applyMeta(newMeta);
      if (newMeta.revision !== oldRevision && this.pendingWrites === 0) {
        await this.fetchActions(oldRevision);
      }
      this.renderCurrent();
      this.updateUI();
      return this.meta;
    } catch {
      if (!this.destroyed) {
        this.pollError = true;
        this.updateWarning();
      }
      return null;
    }
  }

  private async ensureFrameStarted(): Promise<boolean> {
    if (this.destroyed || !this.meta) return false;
    const open = this.getOpenFrame();
    if (open) return open.author_id === this.me.id;
    if (!this.canPaint()) return false;
    if (this.frameStartPromise) return this.frameStartPromise;

    this.frameStartPromise = (async () => {
      try {
        const res = await this.api.startFrame(this.gameId);
        if (this.destroyed) return false;
        const meta = this.meta;
        if (!meta) return false;
        if (res.already_open) {
          const fresh = await this.api.getMeta(this.gameId);
          if (this.destroyed) return false;
          this.applyMeta(fresh);
          this.renderCurrent();
          this.updateUI();
          const freshOpen = this.getOpenFrame();
          return !!freshOpen && freshOpen.author_id === this.me.id;
        }
        let frame = meta.frames.find(
          (f) => f.frame_index === res.frame_index,
        );
        if (!frame) {
          const prevEnd =
            meta.frames.length > 0
              ? meta.frames[meta.frames.length - 1].end_seq
              : -1;
          frame = {
            frame_index: res.frame_index,
            author_id: this.me.id,
            author_username: this.me.username,
            end_seq: prevEnd,
            is_open: true,
            cam_x: 0,
            cam_y: 0,
            cam_zoom: 1,
            cam_w: 0,
            cam_h: 0,
            started_at: Math.floor(Date.now() / 1000),
            updated_at: Math.floor(Date.now() / 1000),
          };
          const wasLatest =
            meta.frames.length === 0 ||
            this.viewingFrameIndex === meta.frames.length - 1;
          meta.frames.push(frame);
          if (wasLatest) this.viewingFrameIndex = meta.frames.length - 1;
        } else {
          frame.is_open = true;
          frame.author_id = this.me.id;
          frame.author_username = this.me.username;
          frame.started_at = Math.floor(Date.now() / 1000);
          frame.updated_at = Math.floor(Date.now() / 1000);
        }
        this.revision = res.revision;
        meta.revision = res.revision;
        this.updateUI();
        this.renderCurrent();
        return true;
      } catch (err) {
        if (this.destroyed) return false;
        if (err instanceof ApiError && err.status === 409) {
          const fresh = await this.api.getMeta(this.gameId).catch(() => null);
          if (fresh && !this.destroyed) {
            this.applyMeta(fresh);
            this.renderCurrent();
            this.updateUI();
          }
        } else {
          this.saveError = true;
          this.updateWarning();
        }
        return false;
      } finally {
        this.frameStartPromise = null;
      }
    })();
    return this.frameStartPromise;
  }

  // ------------------------------------------------------------- local edits

  private commitAction(params: {
    kind: 0 | 1;
    payload: Uint8Array;
    stroke?: Stroke;
    targetSeq?: number;
    clearRedo?: boolean;
    onFailure?: () => void;
  }): boolean {
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) return false;
    const seq = this.actions.length;
    let actionStroke: Stroke | undefined;
    if (isStrokeKind(params.kind)) {
      if (!params.stroke) return false;
      actionStroke = {
        ...params.stroke,
        seq,
        pending: true,
      };
      actionStroke.bbox = computeStrokeBBox(actionStroke);
    }
    const action: Action = {
      seq,
      kind: params.kind,
      payload: params.payload,
      stroke: actionStroke,
      targetSeq: params.targetSeq,
      pending: true,
      playerId: this.me.id,
    };
    this.actions.push(action);
    if (params.clearRedo !== false) this.redoStack = [];
    open.end_seq = seq;
    open.updated_at = Math.floor(Date.now() / 1000);
    this.pendingWrites++;
    this.outbox.push({
      id: newOutboxId(),
      mode: 'action',
      actions: [action],
      items: [{ kind: params.kind, payload: params.payload }],
      onFailure: params.onFailure,
      attempts: 0,
    });
    this.renderCurrent();
    this.updateUI();
    void this.processOutbox();
    return true;
  }

  private commitBatch(
    items: Array<{
      kind: 0 | 1;
      payload: Uint8Array;
      stroke?: Stroke;
      targetSeq?: number;
    }>,
    options?: { clearRedo?: boolean; onFailure?: () => void },
  ): Action[] | null {
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) return null;
    if (items.length === 0) return [];
    const firstSeq = this.actions.length;
    const created: Action[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const seq = firstSeq + i;
      let actionStroke: Stroke | undefined;
      if (isStrokeKind(item.kind)) {
        if (!item.stroke) return null;
        actionStroke = { ...item.stroke, seq, pending: true };
        actionStroke.bbox = computeStrokeBBox(actionStroke);
      }
      const action: Action = {
        seq,
        kind: item.kind,
        payload: item.payload,
        stroke: actionStroke,
        targetSeq: item.targetSeq,
        pending: true,
        playerId: this.me.id,
      };
      created.push(action);
    }
    this.actions.push(...created);
    if (options?.clearRedo !== false) this.redoStack = [];
    const last = created[created.length - 1];
    open.end_seq = last.seq;
    open.updated_at = Math.floor(Date.now() / 1000);
    this.pendingWrites += created.length;
    this.outbox.push({
      id: newOutboxId(),
      mode: 'batch',
      actions: created,
      items: items.map((item) => ({ kind: item.kind, payload: item.payload })),
      onFailure: options?.onFailure,
      attempts: 0,
    });
    this.renderCurrent();
    this.updateUI();
    void this.processOutbox();
    return created;
  }

  private async processOutbox(): Promise<void> {
    if (this.outboxProcessing || this.outboxPaused) return;
    this.outboxProcessing = true;
    try {
      while (this.outbox.length > 0 && !this.destroyed && !this.outboxPaused) {
        const item = this.outbox[0];
        let response: Awaited<ReturnType<ApiClient['postAction']>> & {
          seqs?: number[];
        };
        try {
          if (item.mode === 'batch') {
            const batch = await this.api.postActionsBatch(
              this.gameId,
              item.items,
              item.id,
            );
            response = { revision: batch.revision, seqs: batch.seqs };
          } else {
            const single = item.items[0];
            response = await this.api.postAction(
              this.gameId,
              single.kind,
              single.payload,
              item.id,
            );
          }
        } catch (err) {
          if (this.destroyed) return;
          if (isTransientOutboxError(err) && item.attempts < 3) {
            const wait = retryDelayMs(item.attempts);
            item.attempts++;
            await new Promise((resolve) => window.setTimeout(resolve, wait));
            continue;
          }
          if (isTransientOutboxError(err)) {
            this.outboxPaused = true;
            this.saveError = true;
            this.updateWarning();
            break;
          }
          this.rejectOutbox(err);
          break;
        }
        if (this.destroyed) return;

        if (response.action === 'popped') {
          this.outbox.shift();
          this.pendingWrites = Math.max(
            0,
            this.pendingWrites - item.actions.length,
          );
          this.handleServerPop(response);
          break;
        }
        if (item.mode === 'batch') {
          const seqs = response.seqs;
          if (
            !seqs ||
            seqs.length !== item.actions.length ||
            seqs.some((seq, i) => seq !== item.actions[i].seq)
          ) {
            this.rejectOutbox(new Error('Sequence mismatch'));
            void this.pollInternal(true);
            break;
          }
        } else if (response.seq !== item.actions[0].seq) {
          this.rejectOutbox(new Error('Sequence mismatch'));
          void this.pollInternal(true);
          break;
        }
        this.outbox.shift();
        this.pendingWrites = Math.max(
          0,
          this.pendingWrites - item.actions.length,
        );
        for (const action of item.actions) {
          action.pending = false;
          if (action.stroke) action.stroke.pending = false;
        }
        this.revision = response.revision;
        if (this.meta) this.meta.revision = response.revision;
        this.saveError = false;
        this.updateWarning();
        this.renderCurrent();
        this.updateUI();
      }
    } finally {
      this.outboxProcessing = false;
    }
  }

  private rejectOutbox(err: unknown): void {
    const dropped = this.outbox.slice();
    this.outbox = [];
    this.outboxPaused = false;
    this.pendingWrites = 0;
    this.actions = this.actions.filter((a) => !a.pending);
    const open = this.getOpenFrame();
    if (open) open.end_seq = this.actions.length - 1;
    this.saveError = true;
    for (const item of dropped) item.onFailure?.();
    this.updateWarning();
    this.renderCurrent();
    this.updateUI();
    if (!(err instanceof ApiError) || !err.isNetwork) {
      void this.pollInternal(true);
    }
  }

  private retryOutbox(): void {
    if (!this.outboxPaused) return;
    this.outboxPaused = false;
    this.saveError = false;
    for (const item of this.outbox) item.attempts = 0;
    this.updateWarning();
    void this.processOutbox();
  }

  private discardOutbox(): void {
    const dropped = this.outbox.slice();
    this.outbox = [];
    this.outboxPaused = false;
    this.pendingWrites = 0;
    this.actions = this.actions.filter((a) => !a.pending);
    const open = this.getOpenFrame();
    if (open) open.end_seq = this.actions.length - 1;
    for (const item of dropped) item.onFailure?.();
    this.saveError = false;
    this.updateWarning();
    this.renderCurrent();
    this.updateUI();
    void this.pollInternal(true);
  }

  private handleServerPop(res: {
    action?: string;
    seq?: number;
    revision: number;
    frame_deleted?: boolean;
  }): void {
    const targetSeq = res.seq;
    const remaining = this.outbox.slice();
    this.outbox = [];
    this.pendingWrites = 0;
    for (const item of remaining) item.onFailure?.();
    if (targetSeq !== undefined) {
      const targetAction = this.actions[targetSeq];
      this.actions = this.actions.filter((a) => a.seq < targetSeq);
      if (targetAction) {
        const restored: Action = {
          ...targetAction,
          pending: false,
          stroke: targetAction.stroke
            ? { ...targetAction.stroke, pending: false }
            : undefined,
        };
        this.redoStack.push([restored]);
      }
      if (res.frame_deleted) {
        this.removeLocalOpenFrame();
      } else {
        const open = this.getOpenFrame();
        if (open) open.end_seq = targetSeq - 1;
      }
    }
    this.revision = res.revision;
    if (this.meta) {
      this.meta.revision = res.revision;
    }
    this.saveError = remaining.length > 0;
    this.updateWarning();
    this.renderCurrent();
    this.updateUI();
  }

  private async handleStrokeDone(stroke: Stroke): Promise<void> {
    if (this.destroyed) return;
    const ok = await this.ensureFrameStarted();
    if (!ok || this.destroyed) return;
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) return;
    if (
      !this.commitAction({
        kind: 0,
        payload: encodeStroke(stroke, this.engine.camera.zoom),
        stroke,
        clearRedo: true,
      })
    ) {
      this.saveError = true;
      this.updateWarning();
    }
  }

  private async abandonEmptyFrame(): Promise<void> {
    if (this.frameStartPromise) {
      await this.frameStartPromise.catch(() => false);
    }
    if (this.destroyed) return;
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) return;
    if (this.pendingWrites > 0) return;
    if (open.end_seq > this.prevFrameEnd(open)) return;
    try {
      const zoom = this.engine.camera.zoom;
      const cam = {
        cam_x: this.engine.camera.x,
        cam_y: this.engine.camera.y,
        cam_zoom: zoom,
        cam_w: Math.max(1, this.engine.width / zoom),
        cam_h: Math.max(1, this.engine.height / zoom),
      };
      const res = await this.api.finishFrame(this.gameId, cam);
      if (this.destroyed) return;
      this.revision = res.revision;
      if (this.meta) {
        this.meta.revision = res.revision;
        if (!res.finished) this.removeLocalOpenFrame();
      }
      this.saveError = false;
      this.updateWarning();
    } catch {
      // An abandoned gesture should not raise a save warning.
      return;
    }
    if (!this.destroyed) {
      this.renderCurrent();
      this.updateUI();
    }
  }

  private handleHover(sx: number, sy: number): void {
    this.lastHoverScreen = { x: sx, y: sy };
    if (!this.canDrawCanvasNow()) {
      this.clearCanvasCursors();
      return;
    }
    if (this.tool.mode === 'picker') {
      this.engine.setHoverCursor(null);
      this.engine.setPickerCursor({ x: sx, y: sy });
      return;
    }
    this.engine.setPickerCursor(null);
    if (this.tool.mode !== 'pen' && this.tool.mode !== 'eraser') {
      this.engine.setHoverCursor(null);
      return;
    }
    const world = this.engine.screenToWorld(sx, sy);
    const zoom = this.engine.camera.zoom;
    const radius =
      this.tool.mode === 'eraser'
        ? (10 + Math.max(0, this.tool.size) * 0.6) / zoom
        : this.tool.size / 2;
    this.engine.setHoverCursor({
      x: world.x,
      y: world.y,
      radius,
      erase: this.tool.mode === 'eraser',
      color: this.tool.mode === 'eraser' ? undefined : this.tool.color,
    });
  }

  private handleHoverLeave(): void {
    this.lastHoverScreen = null;
    this.clearCanvasCursors();
  }

  private clearCanvasCursors(): void {
    this.engine.setHoverCursor(null);
    this.engine.setPickerCursor(null);
  }

  private handlePickColor(
    screenX: number,
    screenY: number,
    pointerType: string,
  ): void {
    if (!this.meta || this.cameraMode || !this.canPaint()) return;
    this.pendingPickScreen = { x: screenX, y: screenY, pointerType };
    this.engine.setHoverCursor(null);
    this.engine.setPickerCursor({ x: screenX, y: screenY });
    if (this.pickRafId) return;
    this.pickRafId = requestAnimationFrame(() => {
      this.pickRafId = 0;
      const point = this.pendingPickScreen;
      this.pendingPickScreen = null;
      if (!point || this.destroyed) return;
      this.applyPickedColor(point.x, point.y, point.pointerType);
    });
  }

  private applyPickedColor(
    screenX: number,
    screenY: number,
    pointerType: string,
  ): void {
    if (!this.meta || this.cameraMode || !this.canPaint()) return;
    const world = this.engine.screenToWorld(screenX, screenY);
    const hit = findTopHit(
      this.engine.getStrokes(),
      world.x,
      world.y,
      Math.max(3, 9 / this.engine.camera.zoom),
    );
    const picked = hit
      ? ([...hit.color] as Stroke['color'])
      : this.engine.sampleColor(screenX, screenY);
    if (!picked) return;
    const nextMode = this.tool.mode === 'picker' ? 'pen' : this.tool.mode;
    this.tool = {
      ...this.tool,
      mode: nextMode,
      color: picked,
    };
    this.toolbar.setTool(this.tool);
    this.toolbar.rememberColor(picked);
    this.updateCursorClasses();
    this.engine.setHoverCursor(null);
    if (pointerType !== 'touch') {
      this.engine.setPickerCursor({ x: screenX, y: screenY });
    }
  }

  // -------------------------------------------------------------- selection

  private cloneStroke(stroke: Stroke): Stroke {
    return cloneStroke(stroke);
  }

  private boundsOfStrokes(
    strokes: Stroke[],
  ): [number, number, number, number] | null {
    return boundsOfStrokes(strokes);
  }

  private selectableStrokes(): Stroke[] {
    const cutoff = this.getCurrentCutoff();
    return this.computeVisibleStrokes(cutoff).filter(
      (stroke) => stroke.seq !== undefined && !stroke.pending,
    );
  }

  private updateSelectionOverlay(): void {
    const selected = this.selectableStrokes().filter(
      (stroke) => stroke.seq !== undefined && this.selectedSeqs.has(stroke.seq),
    );
    if (selected.length === 0) {
      this.selectedSeqs.clear();
      this.selectionBounds = null;
      this.engine.setSelectionBounds(null);
      return;
    }
    const present = new Set<number>();
    for (const stroke of selected) {
      if (stroke.seq !== undefined) present.add(stroke.seq);
    }
    for (const seq of Array.from(this.selectedSeqs)) {
      if (!present.has(seq)) this.selectedSeqs.delete(seq);
    }
    this.selectionBounds = this.boundsOfStrokes(selected);
    this.engine.setSelectionBounds(this.selectionBounds);
  }

  private clearSelection(render = true): void {
    this.selectedSeqs.clear();
    this.selectionBounds = null;
    this.selectionDrag = null;
    this.marqueeDrag = null;
    this.engine.setSelectionBounds(null);
    this.engine.setMarqueeBounds(null);
    if (render) this.renderCurrent();
  }

  private getSelectionScreenGeometry(): {
    corners: Array<{ x: number; y: number }>;
    rotation: { x: number; y: number };
    rect: { minX: number; minY: number; maxX: number; maxY: number };
  } | null {
    const bounds = this.selectionBounds;
    if (!bounds) return null;
    const [minX, minY, maxX, maxY] = bounds;
    const corners = [
      this.engine.worldToScreen(minX, minY),
      this.engine.worldToScreen(maxX, minY),
      this.engine.worldToScreen(maxX, maxY),
      this.engine.worldToScreen(minX, maxY),
    ];
    const topCenter = this.engine.worldToScreen((minX + maxX) / 2, minY);
    const xs = corners.map((p) => p.x);
    const ys = corners.map((p) => p.y);
    return {
      corners,
      rotation: { x: topCenter.x, y: topCenter.y - 28 },
      rect: {
        minX: Math.min(...xs),
        minY: Math.min(...ys),
        maxX: Math.max(...xs),
        maxY: Math.max(...ys),
      },
    };
  }

  private handleSelectStart(
    screenX: number,
    screenY: number,
    shift: boolean,
    pointerType: string,
  ): void {
    if (this.tool.mode !== 'select' || !this.canDrawCanvasNow()) return;
    const geometry = this.getSelectionScreenGeometry();
    const handleRadius = pointerType === 'touch' ? 22 : 11;
    if (!shift && geometry && this.selectedSeqs.size > 0) {
      const dist = (p: { x: number; y: number }) =>
        Math.hypot(screenX - p.x, screenY - p.y);
      let kind: SelectionDragState['kind'] | null = null;
      if (dist(geometry.rotation) <= handleRadius) kind = 'turn';
      else if (geometry.corners.some((p) => dist(p) <= handleRadius - 1)) kind = 'scale';
      else if (
        screenX >= geometry.rect.minX &&
        screenX <= geometry.rect.maxX &&
        screenY >= geometry.rect.minY &&
        screenY <= geometry.rect.maxY
      ) {
        kind = 'move';
      }
      if (kind) {
        const base = this.selectableStrokes()
          .filter((stroke) => stroke.seq !== undefined && this.selectedSeqs.has(stroke.seq))
          .map((stroke) => this.cloneStroke(stroke));
        if (base.length > 0) {
          const bounds = this.boundsOfStrokes(base);
          if (bounds) {
            const [minX, minY, maxX, maxY] = bounds;
            const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
            const world = this.engine.screenToWorld(screenX, screenY);
            const dx = world.x - center.x;
            const dy = world.y - center.y;
            this.selectionDrag = {
              kind,
              startWorld: world,
              center,
              startAngle: Math.atan2(dy, dx),
              startDist: Math.max(0.0000001, Math.hypot(dx, dy)),
              baseStrokes: base,
              transformed: base,
              changed: false,
            };
            this.marqueeDrag = null;
            this.engine.setMarqueeBounds(null);
            return;
          }
        }
      }
    }

    this.selectionDrag = null;
    this.marqueeDrag = {
      startSx: screenX,
      startSy: screenY,
      currentSx: screenX,
      currentSy: screenY,
      append: shift,
    };
    this.engine.setMarqueeBounds(null);
  }

  private updateMarqueePreview(): void {
    const drag = this.marqueeDrag;
    if (!drag) return;
    const width = Math.abs(drag.currentSx - drag.startSx);
    const height = Math.abs(drag.currentSy - drag.startSy);
    if (Math.max(width, height) < 3) {
      this.engine.setMarqueeBounds(null);
      return;
    }
    const minSx = Math.min(drag.startSx, drag.currentSx);
    const maxSx = Math.max(drag.startSx, drag.currentSx);
    const minSy = Math.min(drag.startSy, drag.currentSy);
    const maxSy = Math.max(drag.startSy, drag.currentSy);
    const a = this.engine.screenToWorld(minSx, minSy);
    const b = this.engine.screenToWorld(maxSx, maxSy);
    this.engine.setMarqueeBounds([
      Math.min(a.x, b.x),
      Math.min(a.y, b.y),
      Math.max(a.x, b.x),
      Math.max(a.y, b.y),
    ]);
  }

  private applyMarqueeSelection(
    drag: NonNullable<GameView['marqueeDrag']>,
  ): void {
    const dx = Math.abs(drag.currentSx - drag.startSx);
    const dy = Math.abs(drag.currentSy - drag.startSy);
    const visible = this.selectableStrokes();
    if (Math.max(dx, dy) >= 4) {
      const a = this.engine.screenToWorld(
        Math.min(drag.startSx, drag.currentSx),
        Math.min(drag.startSy, drag.currentSy),
      );
      const b = this.engine.screenToWorld(
        Math.max(drag.startSx, drag.currentSx),
        Math.max(drag.startSy, drag.currentSy),
      );
      const rect: [number, number, number, number] = [
        Math.min(a.x, b.x),
        Math.min(a.y, b.y),
        Math.max(a.x, b.x),
        Math.max(a.y, b.y),
      ];
      if (!drag.append) this.selectedSeqs.clear();
      for (const seq of selectStrokesInMarquee(visible, rect)) {
        this.selectedSeqs.add(seq);
      }
      return;
    }

    const world = this.engine.screenToWorld(drag.startSx, drag.startSy);
    const hit = findTopHit(
      visible,
      world.x,
      world.y,
      Math.max(7, 8 / this.engine.camera.zoom),
    );
    if (hit && hit.seq !== undefined) {
      if (drag.append) {
        if (this.selectedSeqs.has(hit.seq)) this.selectedSeqs.delete(hit.seq);
        else this.selectedSeqs.add(hit.seq);
      } else {
        this.selectedSeqs.clear();
        this.selectedSeqs.add(hit.seq);
      }
    } else if (!drag.append) {
      this.selectedSeqs.clear();
    }
  }

  private transformSelectionStroke(
    stroke: Stroke,
    drag: SelectionDragState,
    deltaX: number,
    deltaY: number,
    factor: number,
    angle: number,
  ): Stroke {
    return transformSelectionStroke(stroke, {
      kind: drag.kind,
      center: drag.center,
      deltaX,
      deltaY,
      factor,
      angle,
    });
  }

  private handleSelectMove(screenX: number, screenY: number): void {
    if (this.marqueeDrag) {
      this.marqueeDrag.currentSx = screenX;
      this.marqueeDrag.currentSy = screenY;
      this.updateMarqueePreview();
      return;
    }
    const drag = this.selectionDrag;
    if (!drag) return;
    const world = this.engine.screenToWorld(screenX, screenY);
    let dx = 0;
    let dy = 0;
    let factor = 1;
    let angle = 0;
    let changed = false;
    if (drag.kind === 'move') {
      dx = world.x - drag.startWorld.x;
      dy = world.y - drag.startWorld.y;
      changed = Math.hypot(dx, dy) > 0.001;
    } else if (drag.kind === 'scale') {
      const distance = Math.hypot(
        world.x - drag.center.x,
        world.y - drag.center.y,
      );
      factor = Math.max(0.02, Math.min(50, distance / drag.startDist));
      changed = Math.abs(factor - 1) > 0.0005;
    } else {
      const currentAngle = Math.atan2(
        world.y - drag.center.y,
        world.x - drag.center.x,
      );
      angle = currentAngle - drag.startAngle;
      changed = Math.abs(angle) > 0.0005;
    }
    drag.changed = changed;
    const transformed = drag.baseStrokes.map((stroke) =>
      this.transformSelectionStroke(stroke, drag, dx, dy, factor, angle),
    );
    drag.transformed = transformed;
    const cutoff = this.getCurrentCutoff();
    const rest = this.computeVisibleStrokes(cutoff).filter(
      (stroke) => stroke.seq === undefined || !this.selectedSeqs.has(stroke.seq),
    );
    this.engine.setStrokes([...rest, ...transformed]);
    this.engine.setSelectionBounds(this.boundsOfStrokes(transformed));
  }

  private async handleSelectEnd(): Promise<void> {
    if (this.marqueeDrag) {
      const marquee = this.marqueeDrag;
      this.marqueeDrag = null;
      this.engine.setMarqueeBounds(null);
      this.applyMarqueeSelection(marquee);
      this.updateSelectionOverlay();
      this.renderCurrent();
      return;
    }
    const drag = this.selectionDrag;
    if (!drag) return;
    this.selectionDrag = null;
    if (!drag.changed) {
      this.updateSelectionOverlay();
      this.renderCurrent();
      return;
    }
    if (!this.canDrawCanvasNow()) {
      this.updateSelectionOverlay();
      this.renderCurrent();
      return;
    }
    if (!this.getOpenFrame()) {
      const ok = await this.ensureFrameStarted();
      if (this.destroyed) return;
      if (!ok) {
        this.updateSelectionOverlay();
        this.renderCurrent();
        return;
      }
    }
    if (!this.canDrawCanvasNow() || !this.isOwnLatestOpenFrame()) {
      this.updateSelectionOverlay();
      this.renderCurrent();
      return;
    }
    const originalSeqs = Array.from(this.selectedSeqs);
    const transformed = drag.transformed;
    this.selectedSeqs.clear();
    this.selectionBounds = null;
    this.engine.setSelectionBounds(null);
    const items: Array<{
      kind: 0 | 1;
      payload: Uint8Array;
      stroke?: Stroke;
      targetSeq?: number;
    }> = [];
    for (const stroke of transformed) {
      items.push({
        kind: 0,
        payload: encodeStroke(stroke, this.engine.camera.zoom),
        stroke,
      });
    }
    for (const seq of originalSeqs) {
      items.push({
        kind: 1,
        payload: encodeErase(seq),
        targetSeq: seq,
      });
    }
    const committed = this.commitBatch(items, { clearRedo: true });
    if (committed) {
      for (const action of committed) {
        if (isStrokeKind(action.kind)) this.selectedSeqs.add(action.seq);
      }
      const selectedStrokes = committed
        .filter((action) => isStrokeKind(action.kind) && action.stroke)
        .map((action) => action.stroke!);
      this.selectionBounds = this.boundsOfStrokes(selectedStrokes);
      this.engine.setSelectionBounds(this.selectionBounds);
    }
    this.renderCurrent();
  }

  private handleSelectCancel(): void {
    this.selectionDrag = null;
    this.marqueeDrag = null;
    this.engine.setMarqueeBounds(null);
    this.updateSelectionOverlay();
    this.renderCurrent();
  }

  private handleEraseAt(worldX: number, worldY: number, radiusWorld: number): void {
    if (!this.canDrawCanvasNow()) return;
    const hit = findTopHit(
      this.engine.getStrokes(),
      worldX,
      worldY,
      radiusWorld,
    );
    if (!hit || hit.seq === undefined) return;
    const targetSeq = hit.seq;
    const targetAction = this.actions[targetSeq];
    if (!targetAction || !isStrokeKind(targetAction.kind)) return;
    if (this.erasingTargets.has(targetSeq)) return;
    this.erasingTargets.add(targetSeq);
    void this.processErase(targetSeq).finally(() => {
      this.erasingTargets.delete(targetSeq);
    });
  }

  private async processErase(targetSeq: number): Promise<void> {
    if (this.destroyed || !this.canDrawCanvasNow()) return;
    let open = this.getOpenFrame();
    if (!open) {
      const ok = await this.ensureFrameStarted();
      if (!ok || this.destroyed) return;
      open = this.getOpenFrame();
    }
    if (!open || open.author_id !== this.me.id) return;
    if (!this.canDrawCanvasNow()) return;
    const targetAction = this.actions[targetSeq];
    if (!targetAction || !isStrokeKind(targetAction.kind)) return;
    const payload = encodeErase(targetSeq);
    this.commitAction({
      kind: 1,
      payload,
      targetSeq,
      clearRedo: true,
    });
  }

  private async performUndo(): Promise<void> {
    if (!this.canUndoNow() || this.blockingOp) return;
    this.clearSelection(false);
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) return;
    const prevEnd = this.prevFrameEnd(open);
    const lastSeq = this.actions.length - 1;
    if (lastSeq <= prevEnd) return;
    const popped = this.actions[lastSeq];
    if (!popped || popped.pending) return;

    this.blockingOp = true;
    this.pendingWrites++;
    try {
      this.actions.pop();
      open.end_seq = this.actions.length - 1;
      open.updated_at = Math.floor(Date.now() / 1000);
      this.renderCurrent();
      this.updateUI();

      const res = await this.api.undo(this.gameId);
      if (this.destroyed) return;
      const deletedFrom = res.deleted_from_seq ?? popped.seq;
      let redoUnit: Action[] = [popped];
      if (deletedFrom < popped.seq) {
        const earlier = this.actions.splice(deletedFrom);
        redoUnit = [...earlier, popped];
      }
      this.redoStack.push(redoUnit);
      this.revision = res.revision;
      this.localUndoRevision = res.revision;
      if (this.meta) this.meta.revision = res.revision;
      if (res.frame_deleted) {
        this.removeLocalOpenFrame();
      } else {
        const open2 = this.getOpenFrame();
        if (open2) open2.end_seq = this.actions.length - 1;
      }
      this.saveError = false;
      this.updateWarning();
    } catch (err) {
      if (this.destroyed) return;
      this.actions.push(popped);
      const open2 = this.getOpenFrame();
      if (open2) open2.end_seq = popped.seq;
      this.saveError = true;
      this.updateWarning();
      if (err instanceof ApiError && !err.isNetwork) {
        void this.pollInternal(true);
      }
    } finally {
      this.blockingOp = false;
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      if (!this.destroyed) {
        this.renderCurrent();
        this.updateUI();
      }
    }
  }

  private removeLocalOpenFrame(): void {
    const meta = this.meta;
    if (!meta) return;
    const oldLen = meta.frames.length;
    const wasLatest =
      oldLen === 0 || this.viewingFrameIndex === oldLen - 1;
    const idx = meta.frames.findIndex((f) => f.is_open);
    if (idx >= 0) meta.frames.splice(idx, 1);
    this.cameraMode = false;
    const newLen = meta.frames.length;
    if (newLen === 0) {
      this.viewingFrameIndex = -1;
    } else if (wasLatest) {
      this.viewingFrameIndex = newLen - 1;
    } else {
      this.viewingFrameIndex = Math.min(this.viewingFrameIndex, newLen - 1);
    }
  }

  private async performRedo(): Promise<void> {
    if (!this.canRedoNow() || this.blockingOp) return;
    this.clearSelection(false);
    const peek = this.redoStack[this.redoStack.length - 1];
    if (!peek || peek.length === 0) return;
    this.blockingOp = true;
    let unit: Action[] | null = null;
    try {
      let open = this.getOpenFrame();
      if (!open) {
        const ok = await this.ensureFrameStarted();
        if (!ok || this.destroyed) return;
        open = this.getOpenFrame();
      }
      if (!open || open.author_id !== this.me.id) return;
      unit = this.redoStack.pop() ?? null;
      if (!unit || unit.length === 0) return;
      const items = unit.map((action) => {
        let stroke: Stroke | undefined;
        if (isStrokeKind(action.kind)) {
          stroke = action.stroke
            ? { ...action.stroke }
            : decodeStroke(action.payload);
        }
        return {
          kind: action.kind,
          payload: action.payload,
          stroke,
          targetSeq: action.targetSeq,
        };
      });
      const unitRef = unit;
      const onFailure = () => {
        this.redoStack.push(unitRef);
        this.updateUI();
      };
      if (items.length === 1) {
        const committed = this.commitAction({
          ...items[0],
          clearRedo: false,
          onFailure,
        });
        if (!committed) {
          this.redoStack.push(unit);
          unit = null;
        }
      } else {
        const committed = this.commitBatch(items, {
          clearRedo: false,
          onFailure,
        });
        if (!committed) {
          this.redoStack.push(unit);
          unit = null;
        }
      }
    } catch {
      if (unit) this.redoStack.push(unit);
      this.saveError = true;
      this.updateWarning();
    } finally {
      this.blockingOp = false;
      if (!this.destroyed) {
        this.renderCurrent();
        this.updateUI();
      }
    }
  }

  private async performReopen(): Promise<void> {
    if (!this.canReopenNow() || this.blockingOp) return;
    this.clearSelection(false);
    this.blockingOp = true;
    this.pendingWrites++;
    try {
      const res = await this.api.reopenFrame(this.gameId);
      if (this.destroyed) return;
      this.revision = res.revision;
      if (this.meta) {
        this.meta.revision = res.revision;
        const frame = this.meta.frames.find(
          (f) => f.frame_index === res.frame_index,
        );
        if (frame) {
          frame.is_open = true;
          if (
            frame.author_id !== this.me.id &&
            (this.meta.is_host || this.me.is_root)
          ) {
            frame.author_id = this.me.id;
            frame.author_username = this.me.username;
          }
          frame.started_at = Math.floor(Date.now() / 1000);
          frame.updated_at = Math.floor(Date.now() / 1000);
        }
      }
      this.saveError = false;
      this.updateWarning();
    } catch (err) {
      if (this.destroyed) return;
      this.saveError = true;
      this.updateWarning();
      if (err instanceof ApiError && !err.isNetwork) {
        void this.pollInternal(true);
      }
    } finally {
      this.blockingOp = false;
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      if (!this.destroyed) {
        this.renderCurrent();
        this.updateUI();
      }
    }
  }

  private enterForceFinishMode(): void {
    if (
      !this.meta ||
      this.cameraMode ||
      this.blockingOp ||
      this.pendingWrites > 0
    ) {
      return;
    }
    if (!(this.meta.is_host || this.me.is_root)) return;
    const open = this.getOpenFrame();
    if (!open) return;
    if (this.animation) this.finishAnimationImmediately();
    this.clearSelection(false);
    this.closePresencePopover();
    const visible = this.computeVisibleStrokes(this.actions.length - 1);
    if (visible.length > 0) {
      this.engine.setCamera(
        fitCameraToStrokes(
          visible.slice(-30),
          this.engine.width,
          this.engine.height,
        ),
      );
    }
    this.forceFinishMode = true;
    this.updateViewfinderLayout();
    this.cameraMode = true;
    this.updateUI();
  }

  // -------------------------------------------------------------- camera mode

  private enterCameraMode(): void {
    if (this.cameraMode || !this.canFinishNow()) return;
    if (this.animation) this.finishAnimationImmediately();
    this.clearSelection(false);
    this.closePresencePopover();
    this.forceFinishMode = false;
    this.updateViewfinderLayout();
    this.cameraMode = true;
    this.updateUI();
  }

  private async finishCameraFrame(): Promise<void> {
    if (
      !this.cameraMode ||
      !this.meta ||
      this.blockingOp ||
      this.pendingWrites > 0
    ) {
      return;
    }
    const force = this.forceFinishMode;
    const open = this.getOpenFrame();
    const allowed = force
      ? !!open && (this.meta.is_host || this.me.is_root)
      : !!open && open.author_id === this.me.id;
    if (!allowed) {
      this.cameraMode = false;
      this.forceFinishMode = false;
      this.updateUI();
      return;
    }
    const targetFrame = open!;
    this.blockingOp = true;
    this.pendingWrites++;
    try {
      this.updateViewfinderLayout();
      const capture = this.captureViewport();
      const zoom = this.engine.camera.zoom;
      const center = this.engine.screenToWorld(
        capture.x + capture.w / 2,
        capture.y + capture.h / 2,
      );
      const cam = {
        cam_x: center.x,
        cam_y: center.y,
        cam_zoom: zoom,
        cam_w: capture.w / zoom,
        cam_h: capture.h / zoom,
      };
      const res = force
        ? await this.api.forceFinish(this.gameId, cam)
        : await this.api.finishFrame(this.gameId, cam);
      if (this.destroyed) return;
      const finished = force || ('finished' in res && res.finished);
      this.revision = res.revision;
      if (this.meta) {
        this.meta.revision = res.revision;
        if (finished) {
          const frame = this.meta.frames.find(
            (f) => f.frame_index === targetFrame.frame_index,
          );
          if (frame) {
            frame.is_open = false;
            frame.cam_x = cam.cam_x;
            frame.cam_y = cam.cam_y;
            frame.cam_zoom = cam.cam_zoom;
            frame.cam_w = cam.cam_w;
            frame.cam_h = cam.cam_h;
            frame.updated_at = Math.floor(Date.now() / 1000);
          }
        } else {
          this.removeLocalOpenFrame();
        }
      }
      this.cameraMode = false;
      this.forceFinishMode = false;
      this.saveError = false;
      this.updateWarning();
    } catch (err) {
      if (this.destroyed) return;
      this.saveError = true;
      this.updateWarning();
      if (err instanceof ApiError && err.status === 409) {
        this.cameraMode = false;
        this.forceFinishMode = false;
        void this.pollInternal(true);
      }
    } finally {
      this.blockingOp = false;
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      if (!this.destroyed) {
        this.renderCurrent();
        this.updateUI();
      }
    }
  }

  // --------------------------------------------------------------- playback

  private jumpToFrame(targetIndex: number, animate = true): void {
    const meta = this.meta;
    if (!meta) return;
    if (targetIndex < 0 || targetIndex >= meta.frames.length) return;
    if (this.animation) {
      cancelAnimationFrame(this.animation.rafId);
      this.animation = null;
    }
    const targetFrame = meta.frames[targetIndex];
    const fromCam: Camera = { ...this.engine.camera };
    const isLatest = targetIndex === meta.frames.length - 1;
    const toCam: Camera =
      isLatest && targetFrame.is_open
        ? { ...fromCam }
        : this.cameraForFrame(targetFrame);
    const fromCutoff = this.renderedCutoff;
    let toCutoff = targetFrame.end_seq;
    if (isLatest) toCutoff = this.actions.length - 1;
    toCutoff = Math.min(toCutoff, this.actions.length - 1);
    this.viewingFrameIndex = targetIndex;
    this.clearSelection(false);

    const sameCamera =
      Math.abs(fromCam.x - toCam.x) < 0.001 &&
      Math.abs(fromCam.y - toCam.y) < 0.001 &&
      Math.abs(fromCam.zoom - toCam.zoom) < 0.0001;
    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || reduceMotion || (fromCutoff === toCutoff && sameCamera)) {
      this.engine.setCamera(toCam);
      this.engine.setStrokes(this.computeVisibleStrokes(toCutoff));
      this.renderedCutoff = toCutoff;
      this.updateUI();
      return;
    }

    const duration = Math.max(
      500,
      Math.min(1100, 450 + Math.abs(toCutoff - fromCutoff) * 30),
    );
    let suppressedSeqs: Set<number> | null = null;
    if (!meta.show_erased_strokes) {
      const fromFinal = this.computeVisibleStrokeSeqs(fromCutoff);
      const toFinal = this.computeVisibleStrokeSeqs(toCutoff);
      const maxCutoff = Math.max(fromCutoff, toCutoff);
      const suppressed = new Set<number>();
      for (const action of this.actions) {
        if (action.seq > maxCutoff) break;
        if (
          isStrokeKind(action.kind) &&
          !fromFinal.has(action.seq) &&
          !toFinal.has(action.seq)
        ) {
          suppressed.add(action.seq);
        }
      }
      suppressedSeqs = suppressed;
    }
    const anim: AnimationState = {
      startTime: performance.now(),
      duration,
      fromCam,
      toCam,
      fromCutoff,
      toCutoff,
      suppressedSeqs,
      rafId: 0,
    };
    this.animation = anim;
    this.updateUI();

    const tick = (now: number) => {
      if (this.destroyed || this.animation !== anim) return;
      const p = Math.min(1, (now - anim.startTime) / anim.duration);
      const e =
        p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      const cut = Math.round(
        anim.fromCutoff + (anim.toCutoff - anim.fromCutoff) * p,
      );
      const zoomRatio = anim.toCam.zoom / anim.fromCam.zoom;
      const zoom = anim.fromCam.zoom * Math.pow(zoomRatio, e);
      // When zooming in, move the target toward screen center at a steady
      // screen-space rate so translation keeps up with zoom. When zooming out,
      // interpolating the camera center directly avoids overshooting away from
      // the target.
      const pan =
        zoomRatio >= 1 ? (1 - e) * (anim.fromCam.zoom / zoom) : 1 - e;
      const cam: Camera = {
        x: anim.toCam.x - (anim.toCam.x - anim.fromCam.x) * pan,
        y: anim.toCam.y - (anim.toCam.y - anim.fromCam.y) * pan,
        zoom,
      };
      this.engine.setCamera(cam);
      this.engine.setStrokes(this.computeVisibleStrokes(cut, anim.suppressedSeqs));
      this.renderedCutoff = cut;
      if (p < 1) {
        anim.rafId = requestAnimationFrame(tick);
      } else {
        this.animation = null;
        this.engine.setCamera(anim.toCam);
        this.engine.setStrokes(this.computeVisibleStrokes(anim.toCutoff, anim.suppressedSeqs));
        this.renderedCutoff = anim.toCutoff;
        this.updateUI();
      }
    };
    anim.rafId = requestAnimationFrame(tick);
  }

  private finishAnimationImmediately(): void {
    const anim = this.animation;
    if (!anim) return;
    cancelAnimationFrame(anim.rafId);
    this.animation = null;
    this.engine.setCamera(anim.toCam);
    this.renderedCutoff = anim.toCutoff;
    this.engine.setStrokes(
      this.computeVisibleStrokes(anim.toCutoff, anim.suppressedSeqs),
    );
  }

  private toggleMural(): void {
    if (!this.meta) return;
    if (this.mural.isOpen()) {
      this.mural.hide();
      this.updateUI();
      this.renderCurrent();
      this.callbacks.onMuralClose?.();
      return;
    }
    if (this.cameraMode) return;
    if (this.animation) this.finishAnimationImmediately();
    const capture = this.captureViewport();
    const zoom = this.engine.camera.zoom > 0 ? this.engine.camera.zoom : 1;
    const center = this.engine.screenToWorld(
      capture.x + capture.w / 2,
      capture.y + capture.h / 2,
    );
    this.mural.show(
      this.meta,
      this.actions,
      {
        camera: { x: center.x, y: center.y, zoom },
        worldWidth: capture.w / zoom,
        worldHeight: capture.h / zoom,
      },
      (frameIndex) => {
        this.updateUI();
        this.jumpToFrame(frameIndex, true);
        this.callbacks.onMuralClose?.();
      },
      () => {
        this.updateUI();
        this.renderCurrent();
        this.callbacks.onMuralClose?.();
      },
    );
    this.callbacks.onMuralOpen?.();
    this.updateUI();
  }

  isMuralOpen(): boolean {
    return this.mural.isOpen();
  }

  closeMuralFromHistory(): void {
    if (!this.mural.isOpen()) return;
    this.mural.hide();
    this.updateUI();
    this.renderCurrent();
  }

  private openSettings(): void {
    if (!this.meta || this.isShareViewer) return;
    this.settings.open(this.gameId, this.meta, this.me);
  }

  // ---------------------------------------------------------------- keyboard

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (this.mural.isOpen() && !this.settings.isOpen()) {
        e.preventDefault();
        this.toggleMural();
        return;
      }
      if (this.presenceOpen) {
        this.closePresencePopover();
        e.preventDefault();
        return;
      }
      if (this.cameraMode) {
        e.preventDefault();
        this.cameraMode = false;
        this.forceFinishMode = false;
        this.updateUI();
        return;
      }
    }
    if (isEditableTarget(e.target)) return;
    if (this.settings.isOpen()) return;
    if (!this.meta) return;
    if (
      !this.cameraMode &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (e.key === '0' || e.key.toLowerCase() === 'f')
    ) {
      e.preventDefault();
      this.fitCurrentDrawing();
      return;
    }
    const binding = eventToBinding(e);
    if (!binding) return;
    let action: ShortcutAction | null = null;
    for (const [id, value] of Object.entries(this.shortcuts) as Array<[ShortcutAction, string]>) {
      if (value === binding) {
        action = id;
        break;
      }
    }
    if (!action) return;
    const drawingContext = this.canDrawCanvasNow() && !this.mural.isOpen();
    switch (action) {
      case 'select':
        if (drawingContext) {
          e.preventDefault();
          this.toolbar.setMode('select');
        }
        break;
      case 'pen':
        if (drawingContext) {
          e.preventDefault();
          this.toolbar.setMode('pen');
        }
        break;
      case 'eraser':
        if (drawingContext) {
          e.preventDefault();
          this.toolbar.setMode('eraser');
        }
        break;
      case 'eyedropper':
        if (drawingContext) {
          e.preventDefault();
          this.toolbar.setMode('picker');
        }
        break;
      case 'color':
        if (drawingContext) {
          e.preventDefault();
          this.toolbar.toggleColorPalette();
        }
        break;
      case 'size':
        if (drawingContext) {
          e.preventDefault();
          this.toolbar.toggleSizePalette();
        }
        break;
      case 'undo':
        if (!this.mural.isOpen() && this.canUndoNow()) {
          e.preventDefault();
          void this.performUndo();
        }
        break;
      case 'redo':
        if (!this.mural.isOpen() && this.canRedoNow()) {
          e.preventDefault();
          void this.performRedo();
        }
        break;
      case 'finish':
        if (this.cameraMode) {
          const open = this.getOpenFrame();
          const allowed = this.forceFinishMode
            ? !!open &&
              !!this.meta &&
              this.canPaint() &&
              (this.meta.is_host || this.me.is_root)
            : !!open && open.author_id === this.me.id;
          if (
            allowed &&
            !this.blockingOp &&
            this.pendingWrites === 0
          ) {
            e.preventDefault();
            void this.finishCameraFrame();
          }
        } else if (this.canFinishNow()) {
          e.preventDefault();
          this.enterCameraMode();
        }
        break;
      case 'prev':
        if (!this.cameraMode && !this.mural.isOpen()) {
          e.preventDefault();
          this.jumpToFrame(this.viewingFrameIndex - 1, true);
        }
        break;
      case 'next':
        if (!this.cameraMode && !this.mural.isOpen()) {
          e.preventDefault();
          this.jumpToFrame(this.viewingFrameIndex + 1, true);
        }
        break;
      case 'mural':
        if (!this.cameraMode) {
          e.preventDefault();
          this.toggleMural();
        }
        break;
      case 'settings':
        if (!this.cameraMode && !this.mural.isOpen() && !this.isShareViewer) {
          e.preventDefault();
          this.openSettings();
        }
        break;
    }
  };
}
