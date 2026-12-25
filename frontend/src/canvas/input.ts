import { computeStrokeBBox } from '../binary';
import type { Stroke, StrokePoint, ToolState } from '../types';
import { ZOOM_MAX, ZOOM_MIN, type CanvasEngine } from './engine';
import { simplifyRDP } from './simplify';

export interface InputCallbacks {
  canDraw(): boolean;
  getTool(): ToolState;
  onStrokeStart(): void;
  onStrokeDone(stroke: Stroke): void;
  onCancelStroke?(): void;
  onEraseAt(worldX: number, worldY: number, radiusWorld: number): void;
  onPickColor?(screenX: number, screenY: number, pointerType: string): void;
  onSelectStart?(screenX: number, screenY: number, shiftKey: boolean, pointerType: string): void;
  onSelectMove?(screenX: number, screenY: number): void;
  onSelectEnd?(): void;
  onSelectCancel?(): void;
  onHover?(screenX: number, screenY: number): void;
  onHoverLeave?(): void;
}

interface PointerRecord {
  x: number;
  y: number;
  pointerType: string;
  button: number;
}

type InputMode =
  | 'idle'
  | 'stroke'
  | 'erase'
  | 'pick'
  | 'select'
  | 'pan'
  | 'pinch';

interface PanState {
  pointerId: number;
  startSx: number;
  startSy: number;
  camX: number;
  camY: number;
  zoom: number;
}

interface PinchState {
  ids: [number, number];
  startDist: number;
  startZoom: number;
  worldX: number;
  worldY: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function supportsHover(pointerType: string): boolean {
  return pointerType === 'mouse' || pointerType === 'pen';
}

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

export class InputController {
  private canvas: HTMLCanvasElement;
  private engine: CanvasEngine;
  private callbacks: InputCallbacks;
  private activePointers = new Map<number, PointerRecord>();
  private mode: InputMode = 'idle';
  private spaceHeld = false;

  private activeStroke: Stroke | null = null;
  private strokePointerId: number | null = null;
  private strokeLastScreen = { x: 0, y: 0 };
  private strokeStartNotified = false;

  private erasePointerId: number | null = null;
  private eraseLastScreen = { x: 0, y: 0 };
  private pickPointerId: number | null = null;
  private pickLastScreen = { x: 0, y: 0 };
  private selectPointerId: number | null = null;

  private panState: PanState | null = null;
  private pinchState: PinchState | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    engine: CanvasEngine,
    callbacks: InputCallbacks,
  ) {
    this.canvas = canvas;
    this.engine = engine;
    this.callbacks = callbacks;

    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointercancel', this.onPointerCancel);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    canvas.addEventListener('mousedown', this.onMouseDown);
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('auxclick', this.onContextMenu);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
  }

  destroy(): void {
    this.cancelActiveStroke();
    if (this.wheelLockTimer !== null) window.clearTimeout(this.wheelLockTimer);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('mousedown', this.onMouseDown);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.canvas.removeEventListener('auxclick', this.onContextMenu);
    this.canvas.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
  }

  isActivelyDrawing(): boolean {
    return this.mode === 'stroke' || this.mode === 'erase' || this.mode === 'select';
  }

  isPointerDown(): boolean {
    return this.activePointers.size > 0;
  }

  cancelActiveStroke(): void {
    if (this.mode === 'stroke') {
      this.activeStroke = null;
      this.strokePointerId = null;
      this.strokeStartNotified = false;
      this.engine.setPreview(null);
      this.mode = 'idle';
      this.callbacks.onCancelStroke?.();
    } else if (this.mode === 'pick') {
      this.pickPointerId = null;
      this.mode = 'idle';
    } else if (this.mode === 'select') {
      this.selectPointerId = null;
      this.mode = 'idle';
      this.callbacks.onSelectCancel?.();
    }
  }

  private getPoint(e: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private eraserRadiusWorld(): number {
    const tool = this.callbacks.getTool();
    return (10 + Math.max(0, tool.size) * 0.6) / this.engine.camera.zoom;
  }

  private onMouseDown = (e: MouseEvent) => {
    // Prevent middle-click autoscroll; middle click is the color picker.
    if (e.button === 1) e.preventDefault();
  };

  private onContextMenu = (e: Event) => {
    e.preventDefault();
  };

  private onPointerLeave = (e: PointerEvent) => {
    if (supportsHover(e.pointerType)) this.callbacks.onHoverLeave?.();
  };

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.code === 'Space' && !isEditableTarget(e.target)) {
      this.spaceHeld = true;
      if (this.activePointers.size > 0) e.preventDefault();
    }
  };

  private onKeyUp = (e: KeyboardEvent) => {
    if (e.code === 'Space') {
      this.spaceHeld = false;
    }
  };

  private onWindowBlur = () => {
    this.spaceHeld = false;
  };

  private onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1 && e.button !== 2) {
      return;
    }
    const pt = this.getPoint(e);
    if (
      e.pointerType === 'touch' &&
      this.mode === 'stroke' &&
      this.strokePointerId !== null &&
      this.activePointers.get(this.strokePointerId)?.pointerType === 'pen'
    ) {
      return;
    }
    this.activePointers.set(e.pointerId, {
      x: pt.x,
      y: pt.y,
      pointerType: e.pointerType,
      button: e.button,
    });
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const isMiddlePick = e.pointerType === 'mouse' && e.button === 1;
    if (supportsHover(e.pointerType) && !isMiddlePick) {
      this.callbacks.onHover?.(pt.x, pt.y);
    }

    if (this.activePointers.size === 1) {
      // Middle mouse button picks a color, matching the eyedropper tool.
      if (isMiddlePick) {
        e.preventDefault();
        this.callbacks.onHoverLeave?.();
        this.mode = 'pick';
        this.pickPointerId = e.pointerId;
        this.pickLastScreen = { x: pt.x, y: pt.y };
        this.callbacks.onPickColor?.(pt.x, pt.y, e.pointerType);
        return;
      }
      const wantsPan =
        e.pointerType === 'mouse' && (this.spaceHeld || e.button === 2);
      if (wantsPan) {
        this.startPan(e.pointerId, pt.x, pt.y);
        return;
      }
      if (this.callbacks.canDraw()) {
        this.startPenOrErase(e, pt.x, pt.y);
      } else {
        // View-only, camera mode, or locked by another player: drag pans the canvas.
        this.startPan(e.pointerId, pt.x, pt.y);
      }
      return;
    }

    if (this.activePointers.size === 2) {
      // Second finger: cancel any accidental stroke/selection and start pinch/pan.
      if (this.mode === 'stroke') {
        this.activeStroke = null;
        this.strokePointerId = null;
        this.strokeStartNotified = false;
        this.engine.setPreview(null);
        this.callbacks.onCancelStroke?.();
      }
      if (this.mode === 'erase') {
        this.erasePointerId = null;
      }
      if (this.mode === 'pick') {
        this.pickPointerId = null;
      }
      if (this.mode === 'select') {
        this.selectPointerId = null;
        this.callbacks.onSelectCancel?.();
      }
      this.panState = null;
      this.startPinch();
    }
  };

  private startPan(pointerId: number, sx: number, sy: number): void {
    this.mode = 'pan';
    this.canvas.classList.add('is-panning');
    this.callbacks.onHoverLeave?.();
    this.panState = {
      pointerId,
      startSx: sx,
      startSy: sy,
      camX: this.engine.camera.x,
      camY: this.engine.camera.y,
      zoom: this.engine.camera.zoom,
    };
  }

  private startPinch(): void {
    const entries = Array.from(this.activePointers.entries());
    if (entries.length < 2) return;
    const [idA, a] = entries[0];
    const [idB, b] = entries[1];
    const midSx = (a.x + b.x) / 2;
    const midSy = (a.y + b.y) / 2;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const cam = this.engine.camera;
    const world = this.engine.screenToWorld(midSx, midSy);
    this.mode = 'pinch';
    this.canvas.classList.add('is-panning');
    this.callbacks.onHoverLeave?.();
    this.pinchState = {
      ids: [idA, idB],
      startDist: Math.max(1, dist),
      startZoom: cam.zoom,
      worldX: world.x,
      worldY: world.y,
    };
  }

  private startPenOrErase(e: PointerEvent, sx: number, sy: number): void {
    const tool = this.callbacks.getTool();
    if (tool.mode === 'select') {
      this.mode = 'select';
      this.selectPointerId = e.pointerId;
      this.callbacks.onSelectStart?.(sx, sy, e.shiftKey, e.pointerType);
      return;
    }
    if (tool.mode === 'picker') {
      this.callbacks.onHoverLeave?.();
      this.mode = 'pick';
      this.pickPointerId = e.pointerId;
      this.pickLastScreen = { x: sx, y: sy };
      this.callbacks.onPickColor?.(sx, sy, e.pointerType);
      return;
    }
    if (tool.mode === 'eraser') {
      this.mode = 'erase';
      this.erasePointerId = e.pointerId;
      this.eraseLastScreen = { x: sx, y: sy };
      const world = this.engine.screenToWorld(sx, sy);
      this.callbacks.onEraseAt(world.x, world.y, this.eraserRadiusWorld());
      return;
    }

    this.mode = 'stroke';
    this.strokePointerId = e.pointerId;
    this.strokeStartNotified = false;
    const world = this.engine.screenToWorld(sx, sy);
    const stroke: Stroke = {
      color: [tool.color[0], tool.color[1], tool.color[2], tool.color[3]],
      baseWidth: tool.size,
      points: [{ x: world.x, y: world.y }],
      bbox: [0, 0, 0, 0],
      pending: true,
    };
    stroke.bbox = computeStrokeBBox(stroke);
    this.activeStroke = stroke;
    this.strokeLastScreen = { x: sx, y: sy };
    this.engine.setPreview(stroke);
  }

  private appendStrokePoint(sx: number, sy: number): void {
    const stroke = this.activeStroke;
    if (!stroke) return;
    const dist = Math.hypot(
      sx - this.strokeLastScreen.x,
      sy - this.strokeLastScreen.y,
    );
    if (dist < 0.35) return;
    const world = this.engine.screenToWorld(sx, sy);
    const point: StrokePoint = { x: world.x, y: world.y };
    stroke.points.push(point);
    stroke.bbox = computeStrokeBBox(stroke);
    if (!this.strokeStartNotified) {
      this.strokeStartNotified = true;
      this.callbacks.onStrokeStart();
    }
    this.engine.setPreview(stroke);
    this.strokeLastScreen = { x: sx, y: sy };
  }

  private tryEraseAt(sx: number, sy: number): void {
    const world = this.engine.screenToWorld(sx, sy);
    this.callbacks.onEraseAt(world.x, world.y, this.eraserRadiusWorld());
  }

  private onPointerMove = (e: PointerEvent) => {
    if (!this.activePointers.has(e.pointerId)) {
      if (supportsHover(e.pointerType)) {
        const pt = this.getPoint(e);
        this.callbacks.onHover?.(pt.x, pt.y);
      }
      return;
    }
    const coalesced =
      this.mode === 'stroke' && typeof e.getCoalescedEvents === 'function'
        ? e.getCoalescedEvents()
        : [];
    const events = coalesced.length > 0 ? coalesced : [e];
    for (const ev of events) {
      this.processPointerMove(ev);
    }
    if (
      supportsHover(e.pointerType) &&
      (this.mode === 'stroke' || this.mode === 'erase')
    ) {
      const pt = this.getPoint(e);
      this.callbacks.onHover?.(pt.x, pt.y);
    }
  };

  private processPointerMove(e: PointerEvent): void {
    const rec = this.activePointers.get(e.pointerId);
    if (!rec) return;
    const pt = this.getPoint(e);
    rec.x = pt.x;
    rec.y = pt.y;

    if (this.mode === 'pinch' && this.pinchState) {
      this.updatePinch();
      return;
    }
    if (this.mode === 'pan' && this.panState && this.panState.pointerId === e.pointerId) {
      const ps = this.panState;
      const dx = pt.x - ps.startSx;
      const dy = pt.y - ps.startSy;
      this.engine.setCamera({
        x: ps.camX - dx / ps.zoom,
        y: ps.camY - dy / ps.zoom,
        zoom: ps.zoom,
      });
      return;
    }
    if (this.mode === 'pick' && e.pointerId === this.pickPointerId) {
      const moved = Math.hypot(
        pt.x - this.pickLastScreen.x,
        pt.y - this.pickLastScreen.y,
      );
      if (moved >= 1.5) {
        this.pickLastScreen = { x: pt.x, y: pt.y };
        this.callbacks.onPickColor?.(pt.x, pt.y, e.pointerType);
      }
      return;
    }
    if (this.mode === 'stroke' && e.pointerId === this.strokePointerId) {
      this.appendStrokePoint(pt.x, pt.y);
      return;
    }
    if (this.mode === 'select' && e.pointerId === this.selectPointerId) {
      this.callbacks.onSelectMove?.(pt.x, pt.y);
      return;
    }
    if (this.mode === 'erase' && e.pointerId === this.erasePointerId) {
      const moved = Math.hypot(
        pt.x - this.eraseLastScreen.x,
        pt.y - this.eraseLastScreen.y,
      );
      if (moved >= 1.5) {
        this.eraseLastScreen = { x: pt.x, y: pt.y };
        this.tryEraseAt(pt.x, pt.y);
      }
    }
  }

  private updatePinch(): void {
    const ps = this.pinchState;
    if (!ps) return;
    const a = this.activePointers.get(ps.ids[0]);
    const b = this.activePointers.get(ps.ids[1]);
    if (!a || !b) return;
    const midSx = (a.x + b.x) / 2;
    const midSy = (a.y + b.y) / 2;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const ratio = Math.max(0.001, dist / ps.startDist);
    const newZoom = clamp(
      ps.startZoom * Math.pow(ratio, 1.25),
      ZOOM_MIN,
      ZOOM_MAX,
    );
    const width = this.engine.width;
    const height = this.engine.height;
    this.engine.setCamera({
      x: ps.worldX - (midSx - width / 2) / newZoom,
      y: ps.worldY - (midSy - height / 2) / newZoom,
      zoom: newZoom,
    });
  }

  private finishStroke(commit: boolean): void {
    const stroke = this.activeStroke;
    this.activeStroke = null;
    this.strokePointerId = null;
    this.strokeStartNotified = false;
    this.engine.setPreview(null);
    if (!stroke || !commit) {
      this.callbacks.onCancelStroke?.();
      return;
    }
    const simplified = simplifyRDP(stroke.points, 1.5 / this.engine.camera.zoom);
    stroke.points = simplified;
    stroke.bbox = computeStrokeBBox(stroke);
    stroke.pending = false;
    this.callbacks.onStrokeDone(stroke);
  }

  private handlePointerEnd(e: PointerEvent, isCancel: boolean): void {
    const pt = this.activePointers.get(e.pointerId);
    if (!pt) return;
    if (!isCancel) {
      const screen = this.getPoint(e);
      pt.x = screen.x;
      pt.y = screen.y;
      if (this.mode === 'stroke' && e.pointerId === this.strokePointerId) {
        this.appendStrokePoint(screen.x, screen.y);
      }
    }
    this.activePointers.delete(e.pointerId);
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (supportsHover(e.pointerType)) {
      if (isCancel) {
        this.callbacks.onHoverLeave?.();
      } else {
        const screen = this.getPoint(e);
        this.callbacks.onHover?.(screen.x, screen.y);
      }
    }

    if (this.mode === 'stroke' && e.pointerId === this.strokePointerId) {
      this.finishStroke(!isCancel);
      this.mode = 'idle';
      return;
    }
    if (this.mode === 'erase' && e.pointerId === this.erasePointerId) {
      this.erasePointerId = null;
      this.mode = 'idle';
      return;
    }
    if (this.mode === 'pick' && e.pointerId === this.pickPointerId) {
      this.pickPointerId = null;
      this.mode = 'idle';
      if (!supportsHover(e.pointerType)) this.callbacks.onHoverLeave?.();
      return;
    }
    if (this.mode === 'select' && e.pointerId === this.selectPointerId) {
      this.selectPointerId = null;
      this.mode = 'idle';
      if (isCancel) this.callbacks.onSelectCancel?.();
      else this.callbacks.onSelectEnd?.();
      return;
    }
    if (this.mode === 'pan' && this.panState && e.pointerId === this.panState.pointerId) {
      this.panState = null;
      this.mode = 'idle';
      this.canvas.classList.remove('is-panning');
      return;
    }
    if (this.mode === 'pinch') {
      if (this.activePointers.size < 2) {
        this.pinchState = null;
        this.mode = 'idle';
        this.canvas.classList.remove('is-panning');
      } else {
        this.startPinch();
      }
    }
  }

  private onPointerUp = (e: PointerEvent) => {
    this.handlePointerEnd(e, false);
  };

  private onPointerCancel = (e: PointerEvent) => {
    this.handlePointerEnd(e, true);
  };

  private wheelMode: 'pan' | 'zoom' | null = null;
  private wheelLockTimer: number | null = null;

  private isMouseWheel(e: WheelEvent): boolean {
    // Horizontal scroll is almost always a trackpad
    if (e.deltaX !== 0) return false;

    // Firefox uses line/page mode for physical mice
    if (e.deltaMode !== 0) return true;

    // Chromium/Safari: physical mice fire exact multiples of 120
    const wheelDeltaY = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
    if (typeof wheelDeltaY === 'number' && wheelDeltaY !== 0) {
      return Math.abs(wheelDeltaY) >= 120 && wheelDeltaY % 120 === 0;
    }

    // Fallback: large, exact integer vertical jump
    return Math.abs(e.deltaY) >= 50 && Number.isInteger(e.deltaY);
  }

  private onWheel = (e: WheelEvent) => {
    const MOUSE_ZOOM_STEP = 0.2;
    const TOUCHPAD_ZOOM_SENSITIVITY = 0.02;
    const MAX_ZOOM_DELTA = MOUSE_ZOOM_STEP / TOUCHPAD_ZOOM_SENSITIVITY;
    const LINE_HEIGHT_PX = 16;
    const GESTURE_LOCK_MS = 150;

    e.preventDefault();

    const cam = this.engine.camera;
    const unit =
      e.deltaMode === 1 ? LINE_HEIGHT_PX :
      e.deltaMode === 2 ? this.engine.height : 1;

    // Explicit pinch or Ctrl/Cmd + wheel always zooms (bypasses gesture lock)
    const isExplicitZoom = e.ctrlKey || e.metaKey;

    // Detect mouse wheel (zooms) vs touchpad scroll (pans).
    if (!isExplicitZoom) {
      // Lock the mode on the first event of a gesture
      if (this.wheelMode === null) {
        this.wheelMode = this.isMouseWheel(e) ? 'zoom' : 'pan';
      }
      // Reset the lock timer so momentum stays in the same mode
      if (this.wheelLockTimer !== null) {
        window.clearTimeout(this.wheelLockTimer);
      }
      this.wheelLockTimer = window.setTimeout(() => {
        this.wheelMode = null;
      }, GESTURE_LOCK_MS);
    }

    // Zoom
    if (isExplicitZoom || this.wheelMode === 'zoom') {
      const deltaY = clamp(e.deltaY * unit, -MAX_ZOOM_DELTA, MAX_ZOOM_DELTA);
      const newZoom = clamp(
        cam.zoom * Math.exp(-deltaY * TOUCHPAD_ZOOM_SENSITIVITY),
        ZOOM_MIN,
        ZOOM_MAX,
      );

      if (newZoom === cam.zoom) return;

      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const world = this.engine.screenToWorld(sx, sy);

      this.engine.setCamera({
        x: world.x - (sx - this.engine.width / 2) / newZoom,
        y: world.y - (sy - this.engine.height / 2) / newZoom,
        zoom: newZoom,
      });
      return;
    }

    // Pan
    this.engine.setCamera({
      x: cam.x + (e.deltaX * unit) / cam.zoom,
      y: cam.y + (e.deltaY * unit) / cam.zoom,
      zoom: cam.zoom,
    });
  }
}
