import type { Action, Stroke } from '../types.ts';
import { isStrokeKind } from '../binary.ts';

/** Sparse sequence-addressed action store used by pure sync/selection code. */
export class GameStore {
  private actions = new Map<number, Action>();

  get size(): number {
    return this.actions.size;
  }

  get(seq: number): Action | undefined {
    return this.actions.get(seq);
  }

  has(seq: number): boolean {
    return this.actions.has(seq);
  }

  set(action: Action): void {
    this.actions.set(action.seq, action);
  }

  delete(seq: number): boolean {
    return this.actions.delete(seq);
  }

  clear(): void {
    this.actions.clear();
  }

  replaceAll(actions: Iterable<Action>): void {
    this.actions.clear();
    for (const action of actions) this.actions.set(action.seq, action);
  }

  all(): Action[] {
    return Array.from(this.actions.values()).sort((a, b) => a.seq - b.seq);
  }

  last(): Action | undefined {
    const sorted = this.all();
    return sorted[sorted.length - 1];
  }

  truncateFrom(seq: number): Action[] {
    const removed: Action[] = [];
    for (const [key, action] of Array.from(this.actions.entries())) {
      if (key >= seq) {
        removed.push(action);
        this.actions.delete(key);
      }
    }
    removed.sort((a, b) => a.seq - b.seq);
    return removed;
  }

  visibleStrokes(
    cutoff: number,
    suppress?: ReadonlySet<number> | null,
  ): Stroke[] {
    const visible = new Map<number, Stroke>();
    for (const action of this.all()) {
      if (action.seq > cutoff) break;
      if (isStrokeKind(action.kind) && action.stroke) {
        if (suppress?.has(action.seq)) continue;
        visible.set(action.seq, action.stroke);
      } else if (action.kind === 1 && action.targetSeq !== undefined) {
        visible.delete(action.targetSeq);
      }
    }
    return Array.from(visible.values());
  }
}
