import { ApiError } from '../api.ts';

export function newOutboxId(randomUuid?: () => string): string {
  try {
    const fn =
      randomUuid ??
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? () => crypto.randomUUID()
        : undefined);
    if (fn) return fn();
  } catch {
    // fall through to a non-crypto identifier
  }
  return `action-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function isTransientOutboxError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (err.isNetwork || err.status === 0 || err.status === 429 || err.status >= 500)
  );
}

const RETRY_BASE_MS = [500, 1500, 3000];

export function retryDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const base = RETRY_BASE_MS[attempt] ?? RETRY_BASE_MS[RETRY_BASE_MS.length - 1];
  return Math.round(base * (0.75 + random() * 0.5));
}
