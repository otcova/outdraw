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

const DEFAULT_API_BASE =
  typeof __API_URL__ === 'string' && __API_URL__
    ? __API_URL__
    : 'http://localhost:8080';

export class ApiClient {
  private baseUrl: string;
  private token: string;

  constructor(token: string, baseUrl: string = DEFAULT_API_BASE) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  setToken(token: string) {
    this.token = token;
  }

  getToken(): string {
    return this.token;
  }

  private async raw(
    method: string,
    path: string,
    body?: BodyInit | null,
    contentType?: string,
    timeoutMs = 10000,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {};
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    if (contentType) headers['Content-Type'] = contentType;
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}${path}`, {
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
          ? 'Request timed out'
          : err instanceof Error
            ? err.message
            : 'Network error',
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

  async rotateToken(id: number) {
    return this.json<{ id: number; secret_token: string }>(
      'POST',
      `/api/players/${id}/rotate-token`,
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
    },
  ) {
    return this.json<{
      id: number;
      title: string;
      host_player_id: number;
      show_erased_strokes: boolean;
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

  async removeMember(gameId: number, playerId: number): Promise<void> {
    await this.json<void>(
      'DELETE',
      `/api/games/${gameId}/members/${playerId}`,
    );
  }

  async getMeta(gameId: number): Promise<GameMeta> {
    return this.json<GameMeta>('GET', `/api/games/${gameId}/meta`);
  }

  async getActions(
    gameId: number,
    afterSeq: number,
    clientRev: number,
  ): Promise<ArrayBuffer> {
    const resp = await this.raw(
      'GET',
      `/api/games/${gameId}/actions?after_seq=${afterSeq}&client_rev=${clientRev}`,
    );
    return resp.arrayBuffer();
  }

  async startFrame(gameId: number) {
    return this.json<{
      frame_index: number;
      revision: number;
      already_open?: boolean;
    }>('POST', `/api/games/${gameId}/frames/start`);
  }

  async postAction(gameId: number, kind: 0 | 1, payload: Uint8Array) {
    const body = new Uint8Array(1 + payload.length);
    body[0] = kind;
    body.set(payload, 1);
    const resp = await this.raw(
      'POST',
      `/api/games/${gameId}/actions`,
      body as unknown as BodyInit,
      'application/octet-stream',
    );
    return JSON.parse(await resp.text()) as {
      action?: string;
      seq?: number;
      revision: number;
      frame_deleted?: boolean;
    };
  }

  async undo(gameId: number) {
    return this.json<{ revision: number; frame_deleted: boolean }>(
      'POST',
      `/api/games/${gameId}/undo`,
    );
  }

  async finishFrame(
    gameId: number,
    cam: { cam_x: number; cam_y: number; cam_zoom: number },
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

  async forceFinish(gameId: number) {
    return this.json<{ frame_index: number; revision: number }>(
      'POST',
      `/api/games/${gameId}/frames/force-finish`,
    );
  }
}
