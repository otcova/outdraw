import type {
  GameListItem,
  GameMeta,
  Me,
  PlayerListItem,
} from './types';

export class ApiError extends Error {
  status: number;
  code: string;
  isNetwork: boolean;

  constructor(status: number, code: string, message?: string, isNetwork = false) {
    super(message || code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.isNetwork = isNetwork;
  }
}

export function apiErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.isNetwork) return err.message;
    return err.message || err.code;
  }
  if (err instanceof TypeError) {
    return 'Cannot reach the server. Check your connection and try again.';
  }
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}

const CONFIGURED_API_BASE =
  typeof __API_URL__ === 'string' ? __API_URL__ : '';

function resolveDefaultApiBase(): string {
  if (CONFIGURED_API_BASE) return CONFIGURED_API_BASE;
  const host =
    typeof window !== 'undefined' && window.location.hostname
      ? window.location.hostname
      : 'localhost';
  return `http://${host}:8080`;
}

const DEFAULT_API_BASE = resolveDefaultApiBase();

export class ApiClient {
  private token: string;
  private shareMode: boolean;
  private apiBase: string;
  private actAsPlayerId: number | null = null;

  constructor(
    token: string,
    baseUrl: string = DEFAULT_API_BASE,
    shareMode = false,
  ) {
    this.apiBase = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.shareMode = shareMode;
  }

  static async resolveShare(
    token: string,
    baseUrl: string = DEFAULT_API_BASE,
  ): Promise<GameMeta> {
    const client = new ApiClient(token, baseUrl, true);
    return client.getMeta(0);
  }

  setToken(token: string) {
    this.token = token;
  }

  getToken(): string {
    return this.token;
  }

  setActAsPlayer(playerId: number | null): void {
    this.actAsPlayerId = playerId;
  }

  isViewingAs(): boolean {
    return this.actAsPlayerId !== null;
  }

  async getWebSocketUrl(): Promise<string> {
    const path = this.shareMode
      ? `/api/shares/${encodeURIComponent(this.token)}/ws-ticket`
      : '/api/ws-ticket';
    const { ticket } = await this.json<{ ticket: string }>('POST', path);
    const wsBase = this.apiBase.replace(/^http/, 'ws');
    return `${wsBase}/api/ws?ticket=${encodeURIComponent(ticket)}`;
  }

  private async raw(
    method: string,
    path: string,
    body?: BodyInit | null,
    contentType?: string,
    timeoutMs = 10000,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const upperMethod = method.toUpperCase();
    if (
      this.actAsPlayerId !== null &&
      upperMethod !== 'GET' &&
      upperMethod !== 'HEAD' &&
      upperMethod !== 'OPTIONS' &&
      !(upperMethod === 'POST' && path === '/api/ws-ticket')
    ) {
      throw new ApiError(
        403,
        'read_only_view',
        'Viewing as another player is read-only.',
      );
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    if (contentType) headers['Content-Type'] = contentType;
    if (this.actAsPlayerId !== null && upperMethod === 'GET') {
      headers['X-Act-As-Player'] = String(this.actAsPlayerId);
    }
    let resp: Response;
    try {
      resp = await fetch(`${this.apiBase}${path}`, {
        method,
        headers,
        body: body ?? undefined,
        signal: controller.signal,
      });
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      throw new ApiError(
        0,
        isAbort ? 'timeout' : 'network_error',
        isAbort
          ? 'The server took too long to respond. Try again.'
          : 'Cannot reach the server. Check your connection and try again.',
        true,
      );
    } finally {
      window.clearTimeout(timer);
    }
    if (!resp.ok) {
      let code = `http_${resp.status}`;
      let message = resp.statusText;
      try {
        const data = (await resp.json()) as { error?: string; message?: string };
        if (data.error) code = data.error;
        if (data.message) message = data.message;
      } catch {
        // Non-JSON error body.
      }
      throw new ApiError(resp.status, code, message || code);
    }
    return resp;
  }

  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 10000,
  ): Promise<T> {
    const hasBody = body !== undefined;
    const resp = await this.raw(
      method,
      path,
      hasBody ? JSON.stringify(body) : null,
      hasBody ? 'application/json' : undefined,
      timeoutMs,
    );
    if (resp.status === 204) return undefined as T;
    const text = await resp.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async getMe(): Promise<Me> {
    return this.json<Me>('GET', '/api/me');
  }

  async createPlayer(username: string, isRoot = false) {
    return this.json<{ id: number; username: string; secret_token: string }>(
      'POST',
      '/api/players',
      { username, is_root: isRoot },
    );
  }

  async listPlayers(): Promise<PlayerListItem[]> {
    return this.json<PlayerListItem[]>('GET', '/api/players');
  }

  async patchPlayer(id: number, username: string) {
    return this.json<{ id: number; username: string }>(
      'PATCH',
      `/api/players/${id}`,
      { username },
    );
  }

  async newToken(id: number) {
    return this.json<{ id: number; secret_token: string }>(
      'POST',
      `/api/players/${id}/new-token`,
    );
  }

  async createGame(title: string) {
    return this.json<{ id: number; title: string }>('POST', '/api/games', {
      title,
    });
  }

  async listAllGames(): Promise<GameListItem[]> {
    return this.json<GameListItem[]>('GET', '/api/games');
  }

  async patchGame(
    id: number,
    patch: {
      title?: string;
      host_player_id?: number;
      show_erased_strokes?: boolean;
      new_share_token?: boolean;
    },
  ) {
    return this.json<{
      id: number;
      title: string;
      host_player_id: number;
      show_erased_strokes: boolean;
      share_token: string;
      revision: number;
    }>(
      'PATCH',
      `/api/games/${id}`,
      patch,
    );
  }

  async deleteGame(id: number): Promise<void> {
    await this.json<void>('DELETE', `/api/games/${id}`);
  }

  async invite(
    gameId: number,
    username: string,
    role: 'painter' | 'spectator',
    createIfMissing: boolean,
  ) {
    return this.json<{
      player_id: number;
      username: string;
      role: string;
      created: boolean;
      secret_token?: string;
    }>('POST', `/api/games/${gameId}/invite`, {
      username,
      role,
      create_if_missing: createIfMissing,
    });
  }

  async acceptInvitation(gameId: number): Promise<void> {
    await this.json<void>('POST', `/api/games/${gameId}/invitations/accept`);
  }

  async declineInvitation(gameId: number): Promise<void> {
    await this.json<void>('POST', `/api/games/${gameId}/invitations/decline`);
  }

  async removeMember(gameId: number, playerId: number): Promise<void> {
    await this.json<void>(
      'DELETE',
      `/api/games/${gameId}/members/${playerId}`,
    );
  }

  async getMeta(gameId: number): Promise<GameMeta> {
    if (this.shareMode) {
      return this.json<GameMeta>(
        'GET',
        `/api/shares/${encodeURIComponent(this.token)}/meta`,
      );
    }
    return this.json<GameMeta>('GET', `/api/games/${gameId}/meta`);
  }

  async getActions(
    gameId: number,
    afterSeq: number,
    clientRev: number,
  ): Promise<ArrayBuffer> {
    const url = this.shareMode
      ? `/api/shares/${encodeURIComponent(this.token)}/actions?after_seq=${afterSeq}&client_rev=${clientRev}`
      : `/api/games/${gameId}/actions?after_seq=${afterSeq}&client_rev=${clientRev}`;
    const resp = await this.raw('GET', url);
    return resp.arrayBuffer();
  }

  async startFrame(gameId: number) {
    return this.json<{
      frame_index: number;
      revision: number;
      already_open?: boolean;
    }>('POST', `/api/games/${gameId}/frames/start`);
  }

  async postAction(
    gameId: number,
    kind: 0 | 1 | 2 | 3,
    payload: Uint8Array,
    idempotencyKey?: string,
  ) {
    const body = new Uint8Array(1 + payload.length);
    body[0] = kind;
    body.set(payload, 1);
    const headers = idempotencyKey
      ? { 'Idempotency-Key': idempotencyKey }
      : undefined;
    const resp = await this.raw(
      'POST',
      `/api/games/${gameId}/actions`,
      body as unknown as BodyInit,
      'application/octet-stream',
      10000,
      headers,
    );
    return JSON.parse(await resp.text()) as {
      action?: string;
      seq?: number;
      revision: number;
      frame_deleted?: boolean;
      deleted_from_seq?: number;
      deleted_count?: number;
    };
  }

  async postActionsBatch(
    gameId: number,
    items: Array<{ kind: 0 | 1 | 2 | 3; payload: Uint8Array }>,
    idempotencyKey?: string,
  ) {
    if (items.length === 0 || items.length > 500) {
      throw new Error('Batch must contain 1-500 actions');
    }
    let total = 2;
    for (const item of items) total += 5 + item.payload.length;
    const body = new Uint8Array(total);
    const dv = new DataView(body.buffer);
    dv.setUint16(0, items.length, true);
    let off = 2;
    for (const item of items) {
      body[off] = item.kind;
      dv.setUint32(off + 1, item.payload.length, true);
      body.set(item.payload, off + 5);
      off += 5 + item.payload.length;
    }
    const headers = idempotencyKey
      ? { 'Idempotency-Key': idempotencyKey }
      : undefined;
    const resp = await this.raw(
      'POST',
      `/api/games/${gameId}/actions/batch`,
      body as unknown as BodyInit,
      'application/octet-stream',
      10000,
      headers,
    );
    return JSON.parse(await resp.text()) as {
      seqs: number[];
      first_seq: number;
      last_seq: number;
      revision: number;
    };
  }

  async undo(gameId: number) {
    return this.json<{
      revision: number;
      frame_deleted: boolean;
      deleted_from_seq?: number;
      deleted_count?: number;
      end_seq?: number;
    }>('POST', `/api/games/${gameId}/undo`);
  }

  async finishFrame(
    gameId: number,
    cam: {
      cam_x: number;
      cam_y: number;
      cam_zoom: number;
      cam_w?: number;
      cam_h?: number;
    },
  ) {
    return this.json<{
      finished: boolean;
      frame_deleted?: boolean;
      revision: number;
    }>('POST', `/api/games/${gameId}/frames/finish`, cam);
  }

  async reopenFrame(gameId: number) {
    return this.json<{ frame_index: number; revision: number }>(
      'POST',
      `/api/games/${gameId}/frames/reopen`,
    );
  }

  async forceFinish(
    gameId: number,
    cam?: {
      cam_x: number;
      cam_y: number;
      cam_zoom: number;
      cam_w: number;
      cam_h: number;
    },
  ) {
    return this.json<{ frame_index: number; revision: number }>(
      'POST',
      `/api/games/${gameId}/frames/force-finish`,
      cam,
    );
  }
}
