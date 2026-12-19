import { ApiClient, ApiError } from '../api';
import {
  computeStrokeBBox,
  decodeActionsStream,
  decodeStroke,
  encodeErase,
  encodeStroke,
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
import { InputController } from '../canvas/input';
import { findTopHit } from '../canvas/hitTest';
import { MuralView } from './mural';
import { PlaybackController } from './playback';
import { SettingsModal } from './settings';
import { Toolbar } from './toolbar';
import { el, formatRelativeTime } from './utils';

export interface GameViewCallbacks {
  onExitToFolder(): void;
}

interface OutboxItem {
  action: Action;
  kind: 0 | 1;
  payload: Uint8Array;
  onFailure?: () => void;
}

interface AnimationState {
  startTime: number;
  duration: number;
  fromCam: Camera;
  toCam: Camera;
  fromCutoff: number;
  toCutoff: number;
  rafId: number;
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
  private root: HTMLElement;
  private api: ApiClient;
  private me: Me;
  private gameId: number;
  private callbacks: GameViewCallbacks;

  private container: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private statusEl: HTMLDivElement;
  private titleEl: HTMLDivElement;
  private overlayRoot: HTMLDivElement;
  private fatalEl: HTMLDivElement;

  private engine: CanvasEngine;
  private input: InputController;
  private toolbar: Toolbar;
  private playback: PlaybackController;
  private mosaic: MuralView;
  private settings: SettingsModal;

  private tool: ToolState = {
    mode: 'pen',
    penType: 0,
    color: [35, 35, 40, 255],
    size: 3,
  };

  private meta: GameMeta | null = null;
  private actions: Action[] = [];
  private revision = 0;
  private viewingFrameIndex = -1;
  private renderedCutoff = -1;
  private redoStack: Action[] = [];
  private cameraMode = false;
  private playing = false;
  private playTimer: number | null = null;
  private pollTimer: number | null = null;
  private statusTimer: number | null = null;
  private animation: AnimationState | null = null;

  private outbox: OutboxItem[] = [];
  private outboxProcessing = false;
  private pendingWrites = 0;
  private blockingOp = false;
  private frameStartPromise: Promise<boolean> | null = null;
  private erasingTargets = new Set<number>();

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
  ) {
    this.root = root;
    this.api = api;
    this.me = me;
    this.gameId = gameId;
    this.callbacks = callbacks;

    root.innerHTML = '';
    this.container = el('div', 'game-view');

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'draw-canvas';
    this.container.appendChild(this.canvas);

    const topLeft = el('div', 'game-top-left');
    const exitBtn = el('button', 'exit-btn', '← Folder');
    exitBtn.type = 'button';
    exitBtn.title = 'Back to your player folder';
    exitBtn.addEventListener('click', () => {
      this.destroy();
      this.callbacks.onExitToFolder();
    });
    topLeft.appendChild(exitBtn);
    const titleWrap = el('div', 'game-title-wrap');
    this.titleEl = el('div', 'game-title', 'Loading…');
    titleWrap.appendChild(this.titleEl);
    topLeft.appendChild(titleWrap);
    this.container.appendChild(topLeft);

    const topRight = el('div', 'game-top-right');
    const userChip = el('span', 'user-chip', this.me.username);
    topRight.appendChild(userChip);
    this.container.appendChild(topRight);

    this.statusEl = el('div', 'status-chip', 'Loading game…');
    this.container.appendChild(this.statusEl);

    this.overlayRoot = el('div', 'overlay-root');
    this.container.appendChild(this.overlayRoot);

    const playbackRoot = el('div', 'playback-root');
    this.container.appendChild(playbackRoot);

    this.fatalEl = el('div', 'fatal-overlay');
    this.fatalEl.style.display = 'none';
    this.container.appendChild(this.fatalEl);

    root.appendChild(this.container);

    this.engine = new CanvasEngine(this.canvas);

    this.toolbar = new Toolbar(this.overlayRoot, this.tool, {
      onToolChange: (tool) => {
        this.tool = tool;
      },
      onUndo: () => {
        void this.performUndo();
      },
      onRedo: () => {
        void this.performRedo();
      },
      onFinishDrawing: () => this.enterCameraMode(),
      onTakePicture: () => {
        void this.takePicture();
      },
      onBackToDrawing: () => {
        this.cameraMode = false;
        this.updateUI();
      },
      onReopen: () => {
        void this.performReopen();
      },
      onSettings: () => this.openSettings(),
    }, this.container);

    this.playback = new PlaybackController(playbackRoot, {
      onPrev: () => {
        this.stopPlaying();
        this.jumpToFrame(this.viewingFrameIndex - 1, true);
      },
      onNext: () => {
        this.stopPlaying();
        this.jumpToFrame(this.viewingFrameIndex + 1, true);
      },
      onTogglePlay: () => this.togglePlay(),
      onToggleMural: () => this.toggleMural(),
    });

    this.mosaic = new MuralView(this.overlayRoot);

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
      onEraseAt: (wx, wy, radius) => this.handleEraseAt(wx, wy, radius),
    });

    window.addEventListener('keydown', this.onKeyDown);

    this.updateUI();
    void this.loadInitial();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    if (this.statusTimer !== null) window.clearInterval(this.statusTimer);
    if (this.playTimer !== null) window.clearTimeout(this.playTimer);
    if (this.animation) cancelAnimationFrame(this.animation.rafId);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('keydown', this.onKeyDown);
    this.input.destroy();
    this.engine.destroy();
    this.settings.close();
    this.mosaic.hide();
    this.container.remove();
  }

  // ---------------------------------------------------------------- startup

  private async loadInitial(): Promise<void> {
    if (this.loading || this.destroyed) return;
    this.loading = true;
    this.fatalEl.style.display = 'none';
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
      this.recoverCamera();
      this.renderCurrent();
      this.updateUI();
      this.setupPolling();
    } catch (err) {
      if (this.destroyed) return;
      const message = err instanceof Error ? err.message : 'Unable to load game';
      this.showFatal(message);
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

  private setupPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void this.pollInternal(false);
      }
    }, 4000);
    this.statusTimer = window.setInterval(() => {
      if (!this.destroyed) this.updateStatus();
    }, 1000);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  private onVisibilityChange = () => {
    if (!this.destroyed && document.visibilityState === 'visible') {
      void this.pollInternal(false);
    }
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
    return !!this.meta && (this.meta.role === 'painter' || this.me.is_root);
  }

  private canDrawCanvasNow(): boolean {
    if (!this.meta || !this.canPaint()) return false;
    if (
      this.cameraMode ||
      this.mosaic.isOpen() ||
      this.blockingOp ||
      this.playing ||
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
      this.mosaic.isOpen() ||
      this.blockingOp ||
      this.playing ||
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

  private computeVisibleStrokes(cutoff: number): Stroke[] {
    const map = new Map<number, Stroke>();
    for (const action of this.actions) {
      if (action.seq > cutoff) break;
      if (action.kind === 0 && action.stroke) {
        map.set(action.seq, {
          ...action.stroke,
          seq: action.seq,
          pending: action.pending,
        });
      } else if (action.kind === 1 && action.targetSeq !== undefined) {
        map.delete(action.targetSeq);
      }
    }
    return Array.from(map.values());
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
      const ownOpen = newMeta.frames.some(
        (f) => f.is_open && f.author_id === this.me.id,
      );
      if (!ownOpen) this.cameraMode = false;
    }
  }

  private applyStreamDirect(stream: DecodedActionsStream): void {
    if (stream.truncateTo !== MAX_U32) {
      this.actions = this.actions.filter((a) => a.seq < stream.truncateTo);
      this.redoStack = [];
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
      return;
    }
    this.applyStreamDirect(stream);
  }

  private recoverCamera(): void {
    const frames = this.meta?.frames ?? [];
    if (frames.length > 0) {
      const latest = frames[frames.length - 1];
      if (!latest.is_open) {
        this.engine.setCamera({
          x: latest.cam_x,
          y: latest.cam_y,
          zoom: latest.cam_zoom > 0 ? latest.cam_zoom : 1,
        });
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
        this.engine.setCamera({
          x: prevFinal.cam_x,
          y: prevFinal.cam_y,
          zoom: prevFinal.cam_zoom > 0 ? prevFinal.cam_zoom : 1,
        });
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

  private updateUI(): void {
    if (this.destroyed) return;
    if (!this.meta) {
      this.toolbar.setState({
        cameraMode: false,
        canUndo: false,
        canRedo: false,
        canFinish: false,
        canReopen: false,
        showSettings: false,
        showFinish: false,
        disabled: true,
        cameraDisabled: true,
      });
      this.playback.update({
        currentIndex: 0,
        totalFrames: 0,
        playing: false,
        isMural: false,
        disabled: true,
      });
      this.playback.setVisible(true);
      return;
    }
    const meta = this.meta;
    const canDraw = this.canDrawCanvasNow();
    const open = this.getOpenFrame();
    const viewingLatest =
      meta.frames.length === 0 ||
      this.viewingFrameIndex === meta.frames.length - 1;
    const showFinish =
      !this.cameraMode &&
      viewingLatest &&
      !!open &&
      open.author_id === this.me.id;
    this.toolbar.setState({
      cameraMode: this.cameraMode,
      canUndo: this.canUndoNow(),
      canRedo: this.canRedoNow(),
      canFinish: this.canFinishNow(),
      canReopen: this.canReopenNow(),
      showSettings: meta.is_host || this.me.is_root,
      showFinish,
      disabled: !canDraw,
      cameraDisabled: this.pendingWrites > 0 || this.blockingOp,
    });
    this.playback.setVisible(!this.cameraMode);
    this.playback.update({
      currentIndex: this.viewingFrameIndex,
      totalFrames: meta.frames.length,
      playing: this.playing,
      isMural: this.mosaic.isOpen(),
      disabled:
        this.cameraMode || this.blockingOp || this.animation !== null,
    });
    this.updateStatus();
  }

  private updateStatus(): void {
    if (this.destroyed) return;
    if (!this.meta) {
      this.statusEl.textContent = 'Loading game…';
      return;
    }
    const meta = this.meta;
    const open = this.getOpenFrame();
    const frames = meta.frames;
    const viewingLatest =
      frames.length === 0 || this.viewingFrameIndex === frames.length - 1;
    let text: string;
    if (this.cameraMode) {
      text = 'Camera Mode — frame your shot, then Take Picture.';
    } else if (open) {
      const who =
        open.author_id === this.me.id ? 'You are' : `${open.author_username} is`;
      text = `${who} drawing... (last update ${formatRelativeTime(open.updated_at)})`;
    } else if (!viewingLatest && frames.length > 0) {
      text = `Viewing frame ${this.viewingFrameIndex + 1} of ${frames.length}`;
    } else if (meta.role !== 'painter' && !this.me.is_root) {
      text = 'Spectator — you can watch and browse frames.';
    } else if (frames.length === 0) {
      text = 'Start drawing to open the first frame.';
    } else {
      text = 'Ready for the next frame — start drawing to open one.';
    }
    if (this.playing) text = `Playing — ${text}`;
    this.statusEl.textContent = text;
  }

  private updateWarning(): void {
    this.toolbar.setWarning(
      this.saveError || this.pollError ? WARNING_TEXT : null,
    );
  }

  // --------------------------------------------------------------- networking

  private async pollInternal(force = false): Promise<void> {
    if (this.destroyed || !this.meta) return;
    if (this.pendingWrites > 0 || this.blockingOp || this.frameStartPromise) {
      return;
    }
    if (
      !force &&
      (this.input.isActivelyDrawing() ||
        this.animation !== null ||
        this.playing)
    ) {
      return;
    }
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
    if (params.kind === 0) {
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
      action,
      kind: params.kind,
      payload: params.payload,
      onFailure: params.onFailure,
    });
    this.renderCurrent();
    this.updateUI();
    void this.processOutbox();
    return true;
  }

  private async processOutbox(): Promise<void> {
    if (this.outboxProcessing) return;
    this.outboxProcessing = true;
    try {
      while (this.outbox.length > 0 && !this.destroyed) {
        const item = this.outbox[0];
        let res: Awaited<ReturnType<ApiClient['postAction']>>;
        try {
          res = await this.api.postAction(
            this.gameId,
            item.kind,
            item.payload,
          );
        } catch (err) {
          if (this.destroyed) return;
          this.failOutbox(err);
          break;
        }
        if (this.destroyed) return;
        this.outbox.shift();
        this.pendingWrites = Math.max(0, this.pendingWrites - 1);

        if (res.action === 'popped') {
          this.handleServerPop(res);
          break;
        }
        if (res.seq !== undefined && res.seq !== item.action.seq) {
          this.failOutbox(new Error('Sequence mismatch'));
          void this.pollInternal(true);
          break;
        }
        item.action.pending = false;
        if (item.action.stroke) item.action.stroke.pending = false;
        this.revision = res.revision;
        if (this.meta) this.meta.revision = res.revision;
        this.saveError = false;
        this.updateWarning();
        this.renderCurrent();
        this.updateUI();
      }
    } finally {
      this.outboxProcessing = false;
    }
  }

  private failOutbox(err: unknown): void {
    const dropped = this.outbox.slice();
    this.outbox = [];
    this.pendingWrites = 0;
    this.actions = this.actions.filter((a) => !a.pending);
    const open = this.getOpenFrame();
    if (open) open.end_seq = this.actions.length - 1;
    this.saveError = true;
    for (const item of dropped) item.onFailure?.();
    this.updateWarning();
    this.renderCurrent();
    this.updateUI();
    const isNetwork = err instanceof ApiError && err.isNetwork;
    if (!isNetwork) {
      void this.pollInternal(true);
    }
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
        this.redoStack.push(restored);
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
      this.meta.last_undo_rev = res.revision;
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
    const payload = encodeStroke(stroke);
    if (!this.commitAction({ kind: 0, payload, stroke, clearRedo: true })) {
      this.saveError = true;
      this.updateWarning();
    }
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
    if (!targetAction || targetAction.kind !== 0) return;
    if (targetAction.pending) return;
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
    if (!targetAction || targetAction.pending) return;
    const prevEnd = this.prevFrameEnd(open);
    const lastSeq = this.actions.length - 1;
    if (targetSeq === lastSeq && targetSeq > prevEnd) {
      await this.performUndo();
      return;
    }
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
      this.redoStack.push(popped);
      open.end_seq = this.actions.length - 1;
      open.updated_at = Math.floor(Date.now() / 1000);
      this.renderCurrent();
      this.updateUI();

      const res = await this.api.undo(this.gameId);
      if (this.destroyed) return;
      this.revision = res.revision;
      if (this.meta) {
        this.meta.revision = res.revision;
        this.meta.last_undo_rev = res.revision;
      }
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
      if (this.redoStack[this.redoStack.length - 1] === popped) {
        this.redoStack.pop();
      }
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
    const peek = this.redoStack[this.redoStack.length - 1];
    if (!peek) return;
    this.blockingOp = true;
    let popped: Action | null = null;
    try {
      let open = this.getOpenFrame();
      if (!open) {
        const ok = await this.ensureFrameStarted();
        if (!ok || this.destroyed) return;
        open = this.getOpenFrame();
      }
      if (!open || open.author_id !== this.me.id) return;
      popped = this.redoStack.pop() ?? null;
      if (!popped) return;
      let stroke: Stroke | undefined;
      if (popped.kind === 0) {
        stroke = popped.stroke
          ? { ...popped.stroke }
          : decodeStroke(popped.payload);
      }
      const actionRef = popped;
      const committed = this.commitAction({
        kind: popped.kind,
        payload: popped.payload,
        stroke,
        targetSeq: popped.targetSeq,
        clearRedo: false,
        onFailure: () => {
          this.redoStack.push(actionRef);
          this.updateUI();
        },
      });
      if (!committed) {
        this.redoStack.push(popped);
        popped = null;
      }
    } catch {
      if (popped) this.redoStack.push(popped);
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
    this.blockingOp = true;
    this.pendingWrites++;
    try {
      const res = await this.api.reopenFrame(this.gameId);
      if (this.destroyed) return;
      this.revision = res.revision;
      if (this.meta) {
        this.meta.revision = res.revision;
        this.meta.last_undo_rev = res.revision;
        const frame = this.meta.frames.find(
          (f) => f.frame_index === res.frame_index,
        );
        if (frame) {
          frame.is_open = true;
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

  // -------------------------------------------------------------- camera mode

  private enterCameraMode(): void {
    if (this.cameraMode || !this.canFinishNow()) return;
    this.stopPlaying();
    this.cameraMode = true;
    this.updateUI();
  }

  private async takePicture(): Promise<void> {
    if (
      !this.cameraMode ||
      !this.meta ||
      this.blockingOp ||
      this.pendingWrites > 0
    ) {
      return;
    }
    const open = this.getOpenFrame();
    if (!open || open.author_id !== this.me.id) {
      this.cameraMode = false;
      this.updateUI();
      return;
    }
    this.blockingOp = true;
    this.pendingWrites++;
    try {
      const cam = {
        cam_x: this.engine.camera.x,
        cam_y: this.engine.camera.y,
        cam_zoom: this.engine.camera.zoom,
      };
      const res = await this.api.finishFrame(this.gameId, cam);
      if (this.destroyed) return;
      this.revision = res.revision;
      if (this.meta) {
        this.meta.revision = res.revision;
        if (res.finished) {
          const frame = this.meta.frames.find(
            (f) => f.frame_index === open.frame_index,
          );
          if (frame) {
            frame.is_open = false;
            frame.cam_x = cam.cam_x;
            frame.cam_y = cam.cam_y;
            frame.cam_zoom = cam.cam_zoom;
            frame.updated_at = Math.floor(Date.now() / 1000);
          }
          this.cameraMode = false;
        } else {
          this.removeLocalOpenFrame();
        }
      }
      this.cameraMode = false;
      this.saveError = false;
      this.updateWarning();
    } catch (err) {
      if (this.destroyed) return;
      this.saveError = true;
      this.updateWarning();
      if (err instanceof ApiError && err.status === 409) {
        this.cameraMode = false;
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

  private stopPlaying(): void {
    if (this.playTimer !== null) {
      window.clearTimeout(this.playTimer);
      this.playTimer = null;
    }
    if (this.playing) {
      this.playing = false;
      if (!this.destroyed) this.updateUI();
    }
  }

  private togglePlay(): void {
    if (this.playing) {
      this.stopPlaying();
      return;
    }
    if (
      !this.meta ||
      this.meta.frames.length < 2 ||
      this.cameraMode ||
      this.mosaic.isOpen()
    ) {
      return;
    }
    if (this.animation) {
      cancelAnimationFrame(this.animation.rafId);
      this.animation = null;
    }
    this.playing = true;
    const total = this.meta.frames.length;
    const start =
      this.viewingFrameIndex >= total - 1 || this.viewingFrameIndex < 0
        ? 0
        : this.viewingFrameIndex;
    this.updateUI();
    this.jumpToFrame(start, true, true);
  }

  private jumpToFrame(
    targetIndex: number,
    animate = true,
    keepPlaying = false,
  ): void {
    const meta = this.meta;
    if (!meta) return;
    if (targetIndex < 0 || targetIndex >= meta.frames.length) return;
    if (!keepPlaying && this.playing) this.stopPlaying();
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
        : {
            x: targetFrame.cam_x,
            y: targetFrame.cam_y,
            zoom: targetFrame.cam_zoom > 0 ? targetFrame.cam_zoom : 1,
          };
    const fromCutoff = this.renderedCutoff;
    let toCutoff = targetFrame.end_seq;
    if (isLatest) toCutoff = this.actions.length - 1;
    toCutoff = Math.min(toCutoff, this.actions.length - 1);
    this.viewingFrameIndex = targetIndex;

    const sameCamera =
      Math.abs(fromCam.x - toCam.x) < 0.001 &&
      Math.abs(fromCam.y - toCam.y) < 0.001 &&
      Math.abs(fromCam.zoom - toCam.zoom) < 0.0001;
    if (
      !animate ||
      (fromCutoff === toCutoff && sameCamera)
    ) {
      this.engine.setCamera(toCam);
      this.engine.setStrokes(this.computeVisibleStrokes(toCutoff));
      this.renderedCutoff = toCutoff;
      this.updateUI();
      if (this.playing) this.scheduleNextPlayFrame();
      return;
    }

    const duration = Math.max(
      500,
      Math.min(1100, 450 + Math.abs(toCutoff - fromCutoff) * 30),
    );
    const anim: AnimationState = {
      startTime: performance.now(),
      duration,
      fromCam,
      toCam,
      fromCutoff,
      toCutoff,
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
      const cam: Camera = {
        x: anim.fromCam.x + (anim.toCam.x - anim.fromCam.x) * e,
        y: anim.fromCam.y + (anim.toCam.y - anim.fromCam.y) * e,
        zoom:
          anim.fromCam.zoom *
          Math.pow(anim.toCam.zoom / anim.fromCam.zoom, e),
      };
      this.engine.setCamera(cam);
      this.engine.setStrokes(this.computeVisibleStrokes(cut));
      this.renderedCutoff = cut;
      if (p < 1) {
        anim.rafId = requestAnimationFrame(tick);
      } else {
        this.animation = null;
        this.engine.setCamera(anim.toCam);
        this.engine.setStrokes(this.computeVisibleStrokes(anim.toCutoff));
        this.renderedCutoff = anim.toCutoff;
        this.updateUI();
        if (this.playing) this.scheduleNextPlayFrame();
      }
    };
    anim.rafId = requestAnimationFrame(tick);
  }

  private scheduleNextPlayFrame(): void {
    if (!this.playing || this.destroyed) return;
    if (this.playTimer !== null) window.clearTimeout(this.playTimer);
    this.playTimer = window.setTimeout(() => {
      this.playTimer = null;
      if (!this.playing || this.destroyed) return;
      const meta = this.meta;
      if (!meta || meta.frames.length < 2) {
        this.stopPlaying();
        return;
      }
      const next = (this.viewingFrameIndex + 1) % meta.frames.length;
      this.jumpToFrame(next, true, true);
    }, 450);
  }

  private toggleMural(): void {
    if (!this.meta) return;
    if (this.mosaic.isOpen()) {
      this.mosaic.hide();
      this.updateUI();
      this.renderCurrent();
      return;
    }
    if (this.animation) return;
    this.stopPlaying();
    this.mosaic.show(
      this.meta,
      this.actions,
      (frameIndex) => {
        this.updateUI();
        this.jumpToFrame(frameIndex, true);
      },
      () => {
        this.updateUI();
        this.renderCurrent();
      },
    );
    this.updateUI();
  }

  private openSettings(): void {
    if (!this.meta) return;
    this.settings.open(this.gameId, this.meta, this.me);
  }

  // ---------------------------------------------------------------- keyboard

  private onKeyDown = (e: KeyboardEvent) => {
    if (isEditableTarget(e.target)) return;
    if (this.settings.isOpen()) return;
    if (!this.meta) return;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const key = e.key.toLowerCase();
    if (key === 'z') {
      if (this.mosaic.isOpen()) return;
      e.preventDefault();
      if (e.shiftKey) void this.performRedo();
      else void this.performUndo();
    } else if (key === 'y') {
      if (this.mosaic.isOpen()) return;
      e.preventDefault();
      void this.performRedo();
    }
  };
}
