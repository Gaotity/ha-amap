import { clamp } from "es-toolkit";
import type { HistoryTrackPoint, PlaybackSchedule } from "../data/history";
import type { AMapLngLat, AMapLngLatLike, AMapMap, AMapPixel } from "../types/amap";
import { haversineDistanceMeters } from "./coord-transform";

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

export interface PlaybackZoomProfile {
  knots: number[];
  anchor: number;
}

const ZP_KNOTS = 81;
const ZP_LAST = ZP_KNOTS - 1;
const ZP_DEFAULT = 15.8;
const ZP_DEADBAND = 0.26;
const ZP_M_LAT = 111_320;
const ZP_REFLECT = (idx: number): number => (idx < 0 ? -idx : idx > ZP_LAST ? ZP_LAST * 2 - idx : idx);

function morph1D(src: number[], radius: number, isMax: boolean): number[] {
  const out = new Array<number>(ZP_KNOTS);
  for (let i = 0; i < ZP_KNOTS; i += 1) {
    let best = src[i]!;
    for (let j = i - radius; j <= i + radius; j += 1) {
      const v = src[ZP_REFLECT(j)]!;
      if (isMax ? v > best : v < best) {
        best = v;
      }
    }
    out[i] = best;
  }
  return out;
}

function speedToBaseZoom(speedMps: number): number {
  if (speedMps <= 2.2) return 16.05;
  if (speedMps <= 6.0) return 16.05 + ((speedMps - 2.2) / (6.0 - 2.2)) * (15.55 - 16.05);
  if (speedMps <= 12.5) return 15.55 + ((speedMps - 6.0) / (12.5 - 6.0)) * (14.75 - 15.55);
  if (speedMps <= 20.0) return 14.75 + ((speedMps - 12.5) / (20.0 - 12.5)) * (14.0 - 14.75);
  if (speedMps <= 27.0) return 14.0 + ((speedMps - 20.0) / (27.0 - 20.0)) * (13.55 - 14.0);
  return 13.55;
}

/**
 * Builds an 81-knot playback zoom profile with morphological filtering and plateau latching.
 */
export function buildPlaybackZoomProfile(
  points: HistoryTrackPoint[],
  schedule: PlaybackSchedule
): PlaybackZoomProfile {
  const n = points.length;
  if (n < 2) {
    return { knots: new Array<number>(ZP_KNOTS).fill(ZP_DEFAULT), anchor: ZP_DEFAULT };
  }

  const cumDist = new Array<number>(n);
  const segDist = new Array<number>(n - 1);
  const segDt = new Array<number>(n - 1);
  cumDist[0] = 0;
  for (let i = 1; i < n; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const d = haversineDistanceMeters(a.gcjLng, a.gcjLat, b.gcjLng, b.gcjLat);
    segDist[i - 1] = d;
    segDt[i - 1] = Math.max(0, b.timestampMs - a.timestampMs);
    cumDist[i] = cumDist[i - 1]! + d;
  }

  const totalDist = cumDist[n - 1]!;
  if (totalDist < 80) {
    return { knots: new Array<number>(ZP_KNOTS).fill(ZP_DEFAULT), anchor: ZP_DEFAULT };
  }

  const minZoom =
    totalDist >= 18_000
      ? 13.5
      : totalDist >= 8_000
        ? 13.8
        : totalDist >= 3_000
          ? 14.3
          : totalDist >= 1_200
            ? 14.8
            : 15.4;
  const maxZoom = totalDist >= 8_000 ? 15.7 : totalDist >= 2_000 ? 15.9 : 16.1;

  const dwellStations: number[] = [0, totalDist];
  for (let i = 1; i < n; i += 1) {
    const d = segDist[i - 1]!;
    const dt = segDt[i - 1]!;
    if ((dt >= 120_000 && d < 45) || dt >= 900_000) {
      dwellStations.push(cumDist[i - 1]!, cumDist[i]!);
    }
  }

  const findSeg = (s: number): number => {
    let lo = 0;
    let hi = n - 2;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumDist[mid + 1]! < s) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };

  const interpAt = (s: number): [number, number] => {
    const i = findSeg(s);
    const d = segDist[i]!;
    const t = d > 0 ? clamp((s - cumDist[i]!) / d, 0, 1) : 0;
    const a = points[i]!;
    const b = points[i + 1]!;
    return [a.gcjLng + (b.gcjLng - a.gcjLng) * t, a.gcjLat + (b.gcjLat - a.gcjLat) * t];
  };

  const measureWindow = (sLo: number, sHi: number): { pathLen: number; straightRatio: number; turnDeg: number } => {
    const pathLen = Math.max(0, sHi - sLo);
    const start = interpAt(sLo);
    const end = interpAt(sHi);
    const chord = haversineDistanceMeters(start[0], start[1], end[0], end[1]);
    const mLng = ZP_M_LAT * Math.max(0.15, Math.cos((start[1] * Math.PI) / 180));
    const toLocal = (lng: number, lat: number): [number, number] => [(lng - start[0]) * mLng, (lat - start[1]) * ZP_M_LAT];

    const rawPts: Array<[number, number]> = [[0, 0]];
    for (let i = findSeg(sLo) + 1; i < n && cumDist[i]! < sHi; i += 1) {
      if (cumDist[i]! > sLo) {
        const pt = points[i]!;
        rawPts.push(toLocal(pt.gcjLng, pt.gcjLat));
      }
    }
    const endLocal = toLocal(end[0], end[1]);
    rawPts.push(endLocal);

    // Coalesce short segments below 25 m so minor GPS jitter does not inflate turn angles.
    const simp: Array<[number, number]> = [rawPts[0]!];
    for (let i = 1; i < rawPts.length - 1; i += 1) {
      const prev = simp[simp.length - 1]!;
      const cur = rawPts[i]!;
      if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) >= 25) {
        simp.push(cur);
      }
    }
    if (simp.length === 1) {
      simp.push(endLocal);
    } else {
      const prev = simp[simp.length - 1]!;
      if (Math.hypot(endLocal[0] - prev[0], endLocal[1] - prev[1]) >= 25) {
        simp.push(endLocal);
      } else {
        simp[simp.length - 1] = endLocal;
      }
    }

    let turnDeg = 0;
    for (let i = 1; i < simp.length - 1; i += 1) {
      const a = simp[i - 1]!;
      const b = simp[i]!;
      const c = simp[i + 1]!;
      const v1x = b[0] - a[0];
      const v1y = b[1] - a[1];
      const v2x = c[0] - b[0];
      const v2y = c[1] - b[1];
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-3 || l2 < 1e-3) continue;
      const cosA = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
      turnDeg += (Math.acos(cosA) * 180) / Math.PI;
    }

    return { pathLen, straightRatio: chord / Math.max(1, pathLen), turnDeg };
  };

  const cp = schedule.cumProgress.length === n ? schedule.cumProgress : null;
  let cpCursor = 0;
  const stationAtProgress = (p: number): number => {
    if (p <= 0) return 0;
    if (p >= 1) return totalDist;
    if (!cp) return p * totalDist;
    while (cpCursor < n - 2 && cp[cpCursor + 1]! < p) {
      cpCursor += 1;
    }
    const p0 = cp[cpCursor]!;
    const p1 = cp[cpCursor + 1]!;
    const t = p1 > p0 ? clamp((p - p0) / (p1 - p0), 0, 1) : 0;
    return cumDist[cpCursor]! + segDist[cpCursor]! * t;
  };

  const raw = new Array<number>(ZP_KNOTS);
  for (let k = 0; k < ZP_KNOTS; k += 1) {
    const s = stationAtProgress(k / ZP_LAST);
    const sLo = Math.max(0, s - 140);
    const sHi = Math.min(totalDist, s + 420);

    let mvD = 0;
    let mvMs = 0;
    for (let i = findSeg(sLo); i < n - 1 && cumDist[i]! < sHi; i += 1) {
      const ov = Math.min(sHi, cumDist[i + 1]!) - Math.max(sLo, cumDist[i]!);
      if (ov <= 0) continue;
      const d = segDist[i]!;
      const dt = segDt[i]!;
      const isDwell = (dt >= 60_000 && d < 35) || (dt >= 15_000 && d / (dt / 1000) < 0.35);
      if (!isDwell && d > 0 && dt > 0) {
        mvD += ov;
        mvMs += dt * (ov / d);
      }
    }

    let zBase = mvMs > 0 ? speedToBaseZoom(mvD / (mvMs / 1000)) : 15.55;
    if (totalDist >= 3_000) {
      const mLo = Math.max(0, s - 250);
      const mHi = Math.min(totalDist, s + 1100);
      if (mHi - mLo >= 900) {
        const macro = measureWindow(mLo, mHi);
        if (macro.straightRatio >= 0.94 && macro.turnDeg <= 28) {
          zBase = Math.min(zBase, minZoom + 0.35);
        }
      }
    }

    const win = measureWindow(sLo, sHi);
    const turnDegPerKm = win.turnDeg / Math.max(0.15, win.pathLen / 1000);
    let turnBonus = clamp((turnDegPerKm - 85) / 220, 0, 1) * 0.85;
    if (win.straightRatio < 0.8) {
      turnBonus = Math.max(turnBonus, 0.45);
    }
    let zCur = zBase + turnBonus;

    let dMin = Infinity;
    for (let i = 0; i < dwellStations.length; i += 1) {
      const dist = Math.abs(s - dwellStations[i]!);
      if (dist < dMin) dMin = dist;
    }
    if (dMin < 380) {
      const w = 0.5 * (1 + Math.cos((Math.PI * dMin) / 380));
      const dwellTarget = Math.max(zCur, Math.min(maxZoom, 15.6));
      zCur += (dwellTarget - zCur) * w;
    }

    raw[k] = clamp(zCur, minZoom, maxZoom);
  }

  const baseMs = clamp(12_000 + Math.max(0, schedule.totalDistanceMeters - 2_000) * 0.6, 12_000, 36_000);
  const wRadius = Math.max(4, Math.round((clamp(3200 / baseMs, 0.11, 0.24) * ZP_LAST) / 2));
  const opened = morph1D(morph1D(raw, wRadius, false), wRadius, true);
  const closed = morph1D(morph1D(opened, wRadius, true), wRadius, false);

  const latched = new Array<number>(ZP_KNOTS);
  latched[0] = closed[0]!;
  for (let i = 1; i < ZP_KNOTS; i += 1) {
    const prev = latched[i - 1]!;
    latched[i] = Math.abs(closed[i]! - prev) < ZP_DEADBAND ? prev : closed[i]!;
  }

  let knots = latched;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = knots.slice();
    for (let i = 0; i < ZP_KNOTS; i += 1) {
      const c = knots[i]!;
      const l = i > 0 ? knots[i - 1]! : c;
      const r = i < ZP_LAST ? knots[i + 1]! : c;
      if (c !== l || c !== r) {
        next[i] = 0.25 * l + 0.5 * c + 0.25 * r;
      }
    }
    knots = next;
  }

  const sorted = [...knots].sort((a, b) => a - b);
  return { knots, anchor: sorted[ZP_LAST >> 1]! };
}

/**
 * Samples the target playback zoom from a precomputed profile with speed-multiplier damping.
 */
export function samplePlaybackTargetZoom(
  profile: PlaybackZoomProfile,
  progress: number,
  speedMultiplier = 1
): number {
  const len = profile.knots.length;
  if (len === 0) {
    return profile.anchor;
  }
  const pos = clamp(progress, 0, 1) * (len - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(len - 1, lo + 1);
  const z = profile.knots[lo]! + (profile.knots[hi]! - profile.knots[lo]!) * (pos - lo);
  const s = Number.isFinite(speedMultiplier) ? Math.max(0.1, speedMultiplier) : 1;
  const blend = s <= 1 ? 1 : clamp(Math.pow(s, -0.82), 0.22, 1);
  return profile.anchor + (z - profile.anchor) * blend;
}
