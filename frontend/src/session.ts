export const AUTH_TOKEN_STORAGE_KEY = 'outdraw.playerToken';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Accept either a bare token or a full invite link containing a #token
 * fragment. Query-string links are intentionally not supported.
 */
export function normalizeToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const hashIndex = trimmed.indexOf('#');
  if (hashIndex >= 0) {
    return trimmed.slice(hashIndex + 1).trim();
  }
  if (trimmed.includes('://') || trimmed.includes('?') || trimmed.includes('/')) {
    return '';
  }
  return trimmed;
}

export function loadStoredToken(storage: StorageLike | null = browserStorage()): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(AUTH_TOKEN_STORAGE_KEY);
    const trimmed = value?.trim() ?? '';
    return trimmed || null;
  } catch {
    return null;
  }
}

export function saveStoredToken(
  token: string,
  storage: StorageLike | null = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
  } catch {
    // Storage can be unavailable in private browsing; the in-memory session still works.
  }
}

export function clearStoredToken(storage: StorageLike | null = browserStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    // Ignore unavailable storage.
  }
}
