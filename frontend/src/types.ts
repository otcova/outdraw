export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export type RGBA = [number, number, number, number];

export interface StrokePoint {
  x: number;
  y: number;
  /** 0..255 width multiplier; 128 == 1.0x */
  widthScale: number;
}

export interface Stroke {
  color: RGBA;
  penType: 0 | 1;
  baseWidth: number;
  points: StrokePoint[];
  bbox: [number, number, number, number];
  seq?: number;
  pending?: boolean;
}

export interface Action {
  seq: number;
  kind: 0 | 1;
  payload: Uint8Array;
  stroke?: Stroke;
  targetSeq?: number;
  pending?: boolean;
  playerId?: number;
}

export interface FrameInfo {
  frame_index: number;
  author_id: number;
  author_username: string;
  end_seq: number;
  is_open: boolean;
  cam_x: number;
  cam_y: number;
  cam_zoom: number;
  cam_w: number;
  cam_h: number;
  started_at: number;
  updated_at: number;
}

export interface MemberInfo {
  id: number;
  username: string;
  role: 'painter' | 'spectator';
  is_host: boolean;
  status: 'invited' | 'accepted';
}

export interface GameMeta {
  id: number;
  title: string;
  role: 'painter' | 'spectator';
  is_host: boolean;
  revision: number;
  last_undo_rev: number;
  show_erased_strokes: boolean;
  share_token: string;
  members: MemberInfo[];
  frames: FrameInfo[];
}

export interface PlayerGame {
  id: number;
  title: string;
  role: 'painter' | 'spectator';
  is_host: boolean;
  frame_count: number;
  open_frame_author: string | null;
  updated_at: number;
}

export interface PlayerGameInvitation {
  id: number;
  title: string;
  role: 'painter' | 'spectator';
  host_username: string;
  updated_at: number;
}

export interface Me {
  id: number;
  username: string;
  is_root: boolean;
  games: PlayerGame[];
  invitations: PlayerGameInvitation[];
}

export interface PlayerListItem {
  id: number;
  username: string;
  is_root: boolean;
  secret_token: string;
}

export interface GameListItem {
  id: number;
  title: string;
  host_player_id: number;
  host_username: string;
  frame_count: number;
  created_at: number;
  updated_at: number;
}

export interface ToolState {
  mode: 'select' | 'pen' | 'eraser' | 'picker';
  penType: 0 | 1;
  color: RGBA;
  size: number;
}

export function actionToKindAndPayload(
  kind: 0 | 1,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(1 + payload.length);
  out[0] = kind;
  out.set(payload, 1);
  return out;
}
