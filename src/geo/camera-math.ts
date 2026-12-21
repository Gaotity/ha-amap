import { clamp } from "es-toolkit";
import type { AMapLngLat, AMapLngLatLike, AMapMap, AMapPixel } from "../types/amap";

export const FOCUS_MAX_ZOOM = 17;
export const DEFAULT_FOCUS_ZOOM = 15;
export const RIGHT_CONTROLS_AVOID_PX = 72;

export type CameraLayoutMode = "mobile" | "desktop" | "compact";

export interface FitViewAvoidParams {
  layoutMode: CameraLayoutMode;
  halfHeight?: number;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
}

export type FitViewAvoid = [top: number, bottom: number, left: number, right: number];

export interface ViewportOffsets {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

export interface LayoutOffsetsParams {
  layoutMode: CameraLayoutMode;
  sheetVisibleHeight?: number;
  halfHeight?: number;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
}

export type PixelConstructor = new (x: number, y: number) => AMapPixel;

function nonNegativeFinite(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, value);
}

export function clampFocusZoom(zoom?: number): number {
  if (zoom === undefined || !Number.isFinite(zoom)) {
    return DEFAULT_FOCUS_ZOOM;
  }
  return clamp(zoom, 3, FOCUS_MAX_ZOOM);
}

/**
 * Calculates AMap `setFitView` padding in `[top, bottom, left, right]` order.
 */
export function computeFitViewAvoid(params: FitViewAvoidParams): FitViewAvoid {
  if (params.layoutMode === "compact") {
    return [24, 24, 24, RIGHT_CONTROLS_AVOID_PX];
  }
  if (params.layoutMode === "desktop") {
    const sidebarWidth = params.sidebarCollapsed ? 0 : nonNegativeFinite(params.sidebarWidth);
    return [24, 32, sidebarWidth + 32, RIGHT_CONTROLS_AVOID_PX];
  }
  // Use a fixed half-sheet height so sheet motion does not shift the camera.
  const halfHeight = nonNegativeFinite(params.halfHeight);
  return [56, halfHeight + 48, 44, RIGHT_CONTROLS_AVOID_PX];
}

export function computeViewportOffsetsForLayout(params: LayoutOffsetsParams): ViewportOffsets {
  if (params.layoutMode === "compact") {
    return { top: 0, bottom: 0, left: 0, right: 0 };
  }
  if (params.layoutMode === "desktop") {
    const sidebarWidth = params.sidebarCollapsed ? 0 : nonNegativeFinite(params.sidebarWidth);
    return {
      top: 0,
      bottom: 0,
      left: sidebarWidth > 0 ? sidebarWidth + 12 : 0,
      right: 0
    };
  }
  return {
    top: 0,
    bottom: nonNegativeFinite(params.sheetVisibleHeight ?? params.halfHeight),
    left: 0,
    right: 0
  };
}

/**
 * Calculates a compensated map center so `targetGcjLngLat` stays centered in the visible area.
 */
export function computeCompensatedCenter(
  map: Pick<AMapMap, "lngLatToPixel" | "pixelToLngLat">,
  targetGcjLngLat: AMapLngLatLike,
  targetZoom: number,
  viewportOffsets: ViewportOffsets,
  PixelCtor?: PixelConstructor
): AMapLngLat {
  const top = nonNegativeFinite(viewportOffsets.top);
  const bottom = nonNegativeFinite(viewportOffsets.bottom);
  const left = nonNegativeFinite(viewportOffsets.left);
  const right = nonNegativeFinite(viewportOffsets.right);

  const dx = (left - right) / 2;
  const dy = (top - bottom) / 2;

  const targetPixel = map.lngLatToPixel(targetGcjLngLat, targetZoom);
  const targetX = typeof targetPixel.getX === "function" ? targetPixel.getX() : targetPixel.x;
  const targetY = typeof targetPixel.getY === "function" ? targetPixel.getY() : targetPixel.y;

  const compensatedX = targetX - dx;
  const compensatedY = targetY - dy;

  const ResolvedPixel = PixelCtor ?? (typeof window !== "undefined" ? window.AMap?.Pixel : undefined);
  const compensatedPixel: AMapPixel = ResolvedPixel
    ? new ResolvedPixel(compensatedX, compensatedY)
    : {
        x: compensatedX,
        y: compensatedY,
        getX: () => compensatedX,
        getY: () => compensatedY
      };

  return map.pixelToLngLat(compensatedPixel, targetZoom);
}
