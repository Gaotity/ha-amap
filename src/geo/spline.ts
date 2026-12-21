import type { HistoryTrackPoint } from "../data/history";
import { haversineDistanceMeters, toWgs84 } from "./coord-transform";

export interface SplineOptions {
  maxSubdivisions?: number;
  minChordMeters?: number;
  longGapMeters?: number;
  longGapMs?: number;
}

const M_LAT = 111_320;
const LONG_GAP_M = 3500;
const LONG_GAP_MS = 480_000;

/** Gives the Haversine distance in meters between two track points. */
export const ptDist = (a: HistoryTrackPoint, b: HistoryTrackPoint): number =>
  haversineDistanceMeters(a.gcjLng, a.gcjLat, b.gcjLng, b.gcjLat);

/** Gives true when two anchors span an unobserved blackout gap. */
export function isBlackoutGap(a: HistoryTrackPoint, b: HistoryTrackPoint, maxM = LONG_GAP_M, maxMs = LONG_GAP_MS): boolean {
  return b.timestampMs - a.timestampMs > maxMs && ptDist(a, b) > maxM;
}

/** Gives the meter scale factor for longitude at a latitude. */
export const planeScale = (lat: number): number => M_LAT * Math.max(0.1, Math.cos((lat * Math.PI) / 180));

/** Gives the minimum distance in meters from a point to a segment. */
export function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

/** Makes a synthetic track point converted from GCJ-02 back to WGS-84. */
export function mkTrackPt(ts: number, gcjLng: number, gcjLat: number, b: HistoryTrackPoint): HistoryTrackPoint {
  const [wgsLng, wgsLat] = toWgs84(gcjLng, gcjLat, "gcj02");
  return { ...b, timestampMs: ts, rawLng: gcjLng, rawLat: gcjLat, gcjLng, gcjLat, wgsLng, wgsLat, gpsAccuracy: b.gpsAccuracy ?? null };
}

function tan(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dt1: number): [number, number] {
  const ux = bx - ax, uy = by - ay, wx = cx - bx, wy = cy - by;
  const c0 = Math.hypot(ux, uy), c1 = Math.hypot(wx, wy);
  const d0 = Math.sqrt(Math.max(1, c0)), d2 = Math.sqrt(Math.max(1, c1)), w = d0 + d2;
  let mx = ((d2 * ux) / d0 + (d0 * wx) / d2) * (dt1 / w);
  let my = ((d2 * uy) / d0 + (d0 * wy) / d2) * (dt1 / w);
  const lo = Math.min(c0, c1), m = Math.hypot(mx, my), cap = 0.5 * lo;
  // Clamp tangents on sharp reversals (>135 deg) and asymmetric chords (>6:1).
  if (m > cap && (lo <= 0 || Math.max(c0, c1) / lo > 6 || (ux * wx + uy * wy) / (c0 * c1) < -Math.SQRT1_2)) {
    mx *= cap / m;
    my *= cap / m;
  }
  return [mx, my];
}

/** Fits a centripetal Catmull-Rom spline (alpha=0.5) through observed points. */
export function fitCentripetalTrack(points: HistoryTrackPoint[], opts: SplineOptions = {}): HistoryTrackPoint[] {
  const n = points.length;
  if (n < 3) return points.slice();
  const maxSub = opts.maxSubdivisions ?? 8, minC = opts.minChordMeters ?? 40, maxM = opts.longGapMeters ?? LONG_GAP_M, maxMs = opts.longGapMs ?? LONG_GAP_MS;
  const { gcjLng: lng0, gcjLat: lat0 } = points[0]!, mLng = planeScale(lat0);
  const xs: number[] = [], ys: number[] = [], gap: boolean[] = [];
  for (let i = 0; i < n; i += 1) {
    xs.push((points[i]!.gcjLng - lng0) * mLng);
    ys.push((points[i]!.gcjLat - lat0) * M_LAT);
    if (i > 0) gap.push(isBlackoutGap(points[i - 1]!, points[i]!, maxM, maxMs));
  }
  const cAt = (r: number[], i: number) => (i < 0 ? 2 * r[0]! - r[1]! : i >= n ? 2 * r[n - 1]! - r[n - 2]! : r[i]!);
  const out: HistoryTrackPoint[] = [points[0]!];
  for (let i = 0; i < n - 1; i += 1) {
    const a = points[i]!, b = points[i + 1]!, x1 = xs[i]!, y1 = ys[i]!, x2 = xs[i + 1]!, y2 = ys[i + 1]!;
    const c = Math.hypot(x2 - x1, y2 - y1);
    const subs = maxSub > 0 && !gap[i] && c >= minC && c <= maxM ? Math.min(maxSub, Math.max(2, Math.round(c / 180))) : 0;
    if (subs > 0) {
      const dt = Math.sqrt(Math.max(1, c)), gL = i > 0 && gap[i - 1], gR = i + 2 < n && gap[i + 1];
      // Treat an adjacent blackout gap as an isolated boundary.
      const [m1x, m1y] = tan(gL ? 2 * x1 - x2 : cAt(xs, i - 1), gL ? 2 * y1 - y2 : cAt(ys, i - 1), x1, y1, x2, y2, dt);
      const [m2x, m2y] = tan(x1, y1, x2, y2, gR ? 2 * x2 - x1 : cAt(xs, i + 2), gR ? 2 * y2 - y1 : cAt(ys, i + 2), dt);
      // Compute Hermite cubic terms for u in (0, 1).
      for (let k = 1; k <= subs; k += 1) {
        const u = k / (subs + 1), h = u * u * (3 - 2 * u), um = u - 1, q = u * um;
        out.push(mkTrackPt(Math.round(a.timestampMs + (b.timestampMs - a.timestampMs) * u), lng0 + ((1 - h) * x1 + h * x2 + q * (um * m1x + u * m2x)) / mLng, lat0 + ((1 - h) * y1 + h * y2 + q * (um * m1y + u * m2y)) / M_LAT, a));
      }
    }
    out.push(b);
  }
  return out;
}
