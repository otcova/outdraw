import type { Camera } from '../types';

export interface SavedCrop {
  cam_x: number;
  cam_y: number;
  cam_zoom: number;
  cam_w: number;
  cam_h: number;
}

const ZOOM_MIN = 0.000001;
const ZOOM_MAX = 1000000;
export const LEGACY_CROP_W = 1146;
export const LEGACY_CROP_H = 764;

/**
 * Restore a finished frame at the largest zoom that keeps its saved crop fully
 * visible in the current viewport (contain rather than cover), regardless of
 * whether the game was saved on a phone or a desktop screen.
 */
export function fitCameraToCrop(
  frame: SavedCrop,
  viewportW: number,
  viewportH: number,
  margin = 0.96,
): Camera {
  const savedZoom = frame.cam_zoom > 0 ? frame.cam_zoom : 1;
  let worldW = frame.cam_w;
  let worldH = frame.cam_h;
  if (!(worldW > 0 && worldH > 0)) {
    worldW = LEGACY_CROP_W / savedZoom;
    worldH = LEGACY_CROP_H / savedZoom;
  }
  const width = Math.max(1, viewportW);
  const height = Math.max(1, viewportH);
  const fit = Math.min((width * margin) / worldW, (height * margin) / worldH);
  return {
    x: frame.cam_x,
    y: frame.cam_y,
    zoom: Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, fit)),
  };
}
