export const STROKE_SIZE_MIN = 1e-12;
export const STROKE_SIZE_MAX = 1e12;

export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export type RGBA = [number, number, number, number];

export interface StrokePoint {
  x: number;
  y: number;
}

export interface Stroke {
  color: RGBA;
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
  color: RGBA;
  size: number;
}
