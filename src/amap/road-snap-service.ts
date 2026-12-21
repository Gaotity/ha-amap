import { DEFAULT_DAILY_ROAD_SNAP_CAP, MAX_DAILY_ROAD_SNAP_CAP } from "../config/schema";
import { computeCorridorSupport, type CorridorSample } from "../data/corridor-memory";
import type { HistoryTrackPoint, HistoryTripLeg, NormalizedHistoryEntry } from "../data/history";
import { fitClothoidTrack } from "../geo/clothoid";
import { haversineDistanceMeters, outOfChina } from "../geo/coord-transform";
import { mergeTrackerTelemetry, smoothTrackRts } from "../geo/kinematics";
import { mkTrackPt, planeScale, ptDist, segDist } from "../geo/spline";
import type { AMapGraspRoadPoint, AMapNamespace } from "../types/amap";
import type { CoordType } from "../types/config";
import { GeocoderDailyBudget, type GeocoderBudgetStatus, type GeocoderErrorInfo, type StorageLike } from "./geocoder-budget";
import { loadAllowedPlugins } from "./plugin-allowlist";
import { PersistentLruCache, SerialQuotaQueue, defaultStorage, toQuotaErrorPayload } from "./quota-cache";
import { normalizeServiceHost } from "./sdk-loader";

export const ROAD_SNAP_CACHE_STORAGE_KEY = "ha-amap-card:road-snap-cache:v4";
export const ROAD_SNAP_BUDGET_STORAGE_KEY = "ha-amap-card:road-snap-budget:v4";
export const ROAD_SNAP_CACHE_TTL_MS = 86_400_000;
export const ROAD_SNAP_CACHE_MAX_ENTRIES = 80;
export const ROAD_SNAP_MIN_INTERVAL_MS = 220;
export const ROAD_SNAP_TIMEOUT_MS = 10_000;

const M_LAT = 111_320;
const TURN_THRESHOLD_RAD = (38 * Math.PI) / 180;
const MAX_PRISM_SPEED_MPS = 46;
const CONFIDENCE_HIGH_THRESHOLD = 0.72;
const HISTORY_ASSIST_MIN_SUPPORT = 0.25;
const TRACKER_MATCH_PAD_MS = 20_000;
const MIN_TANGENT_M = 10;
const MIN_TURN_SEG_M = 15;

export type RoadSnapMode = "walking" | "grasp" | "driving";

export interface RoadSnapServiceOptions {
  budget?: GeocoderDailyBudget;
  storage?: StorageLike | null;
  now?: () => number;
  minIntervalMs?: number;
  maxEntries?: number;
  ttlMs?: number;
  timeoutMs?: number;
  dailyCap?: number;
}

export interface SnapLegsInput {
  legs: HistoryTripLeg[];
  enableRoadSnap: boolean;
  amap: AMapNamespace | null;
  trackerEntries?: NormalizedHistoryEntry[];
  historicalSamples?: CorridorSample[];
  coordType?: CoordType;
  amapKey?: string;
  serviceHost?: string;
}

interface ProxyFetchCtx {
  host: string;
  key: string;
  timeoutMs: number;
}

type Coord = [number, number];
type DoneFn = (c: Coord[], err: GeocoderErrorInfo | string | null) => void;
type ReqFn = (key: string, plugin: "AMap.Driving" | "AMap.Walking" | "AMap.GraspRoad", exec: (done: DoneFn) => void) => Promise<Coord[]>;
type ScoreSpanFn = (a: HistoryTrackPoint, b: HistoryTrackPoint) => number;

interface RouteCandidate {
  coords: Coord[];
  distanceM: number;
  durationS: number;
}

interface SubSnapResult {
  points: HistoryTrackPoint[];
  historyAssisted: boolean;
  endHeadingRad: number | null;
}

interface SnapLegResult {
  points: HistoryTrackPoint[];
  historyAssisted: boolean;
}

const ll = (p: HistoryTrackPoint): Coord => [p.gcjLng, p.gcjLat];
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const coord6 = ([x, y]: Coord): Coord => [round6(x), round6(y)];
const ll6 = (p: HistoryTrackPoint): Coord => [round6(p.gcjLng), round6(p.gcjLat)];
const pDist = (a: Coord, b: Coord) => haversineDistanceMeters(a[0], a[1], b[0], b[1]);
const pathDist = (c: Coord[]) => c.reduce((s, p, i) => (i ? s + pDist(c[i - 1]!, p) : 0), 0);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const roundPts = (c: Coord[]): Coord[] => c.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]);
const fmtCoord = (lng: number, lat: number) => `${lng.toFixed(4)},${lat.toFixed(4)}`;
const cacheKey = (m: string, a: HistoryTrackPoint[]) => `${m}:${a.map((p) => fmtCoord(p.gcjLng, p.gcjLat)).join(";")}`;

function isScriptLoadFailure(st: string, res: unknown): boolean {
  if (st === "complete") {
    return false;
  }
  const raw = String(res);
  const info = String((res as { info?: unknown } | null)?.info ?? "");
  return (
    raw.includes("[object Event]") ||
    raw.includes("Request Error") ||
    info.includes("[object Event]") ||
    info.includes("Request Error")
  );
}

async function fetchProxyDirection(
  ctx: ProxyFetchCtx,
  subpath: "v3/direction/driving" | "v3/direction/walking",
  query: Record<string, string>,
): Promise<{ ok: true; data: unknown } | { ok: false; err: GeocoderErrorInfo | string }> {
  if (typeof globalThis.fetch !== "function") {
    return { ok: false, err: "[object Event]" };
  }
  const qs = new URLSearchParams({
    platform: "JS",
    s: "rsv3",
    logversion: "2.0",
    sdkversion: "2.0",
    key: ctx.key,
    ...query,
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ctx.timeoutMs);
  try {
    const resp = await globalThis.fetch(`${ctx.host}/${subpath}?${qs.toString()}`, {
      method: "GET",
      credentials: "same-origin",
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return { ok: false, err: `HTTP_${resp.status}` };
    }
    const data = (await resp.json()) as Record<string, unknown>;
    return String(data?.status) === "1"
      ? { ok: true, data }
      : { ok: false, err: toQuotaErrorPayload("error", data) };
  } catch (err) {
    return { ok: false, err: toQuotaErrorPayload("error", err) };
  } finally {
    clearTimeout(timer);
  }
}

function rdp(pts: HistoryTrackPoint[], eps: number): HistoryTrackPoint[] {
  if (pts.length <= 2) {
    return pts.slice();
  }
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  const mLng = planeScale(a.gcjLat);
  const bx = (b.gcjLng - a.gcjLng) * mLng;
  const by = (b.gcjLat - a.gcjLat) * M_LAT;
  let maxD = 0;
  let maxI = 0;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = segDist((pts[i]!.gcjLng - a.gcjLng) * mLng, (pts[i]!.gcjLat - a.gcjLat) * M_LAT, 0, 0, bx, by);
    if (d > maxD) {
      maxD = d;
      maxI = i;
    }
  }
  return maxD <= eps ? [a, b] : [...rdp(pts.slice(0, maxI + 1), eps).slice(0, -1), ...rdp(pts.slice(maxI), eps)];
}

function capPts(pts: HistoryTrackPoint[], max: number): HistoryTrackPoint[] {
  return pts.length <= max ? pts : Array.from({ length: max }, (_, i) => pts[Math.round((i * (pts.length - 1)) / (max - 1))]!);
}

function toCoord(raw: unknown): Coord | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as { getLng?: () => number; getLat?: () => number; lng?: unknown; lat?: unknown; x?: unknown; y?: unknown };
  const x = Array.isArray(raw) ? Number(raw[0]) : o.getLng ? o.getLng() : Number(o.lng ?? o.x);
  const y = Array.isArray(raw) ? Number(raw[1]) : o.getLat ? o.getLat() : Number(o.lat ?? o.y);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

function extractStepPath(steps: Array<{ path?: unknown[]; polyline?: unknown }> | undefined): Coord[] {
  const out: Coord[] = [];
  const push = (pt: Coord | null) => {
    const prev = out[out.length - 1];
    if (pt && (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6)) {
      out.push(pt);
    }
  };
  for (const s of steps ?? []) {
    if (Array.isArray(s.path) && s.path.length > 0) {
      for (const item of s.path) {
        push(toCoord(item));
      }
    } else if (typeof s.polyline === "string" && s.polyline.length > 0) {
      for (const pair of s.polyline.split(";")) {
        const parts = pair.split(",");
        if (parts.length >= 2 && parts[0] && parts[1]) {
          const x = Number(parts[0]);
          const y = Number(parts[1]);
          if (Number.isFinite(x) && Number.isFinite(y)) {
            push([x, y]);
          }
        }
      }
    }
  }
  return out;
}

function extractCandidates(res: unknown): RouteCandidate[] {
  type RawRoute = {
    distance?: unknown;
    time?: unknown;
    duration?: unknown;
    steps?: Array<{ path?: unknown[]; polyline?: unknown }>;
  };
  const rec = res as { routes?: unknown[]; route?: { paths?: unknown[] } } | null;
  const routes = (
    Array.isArray(rec?.routes)
      ? rec.routes
      : Array.isArray(rec?.route?.paths)
        ? rec.route.paths
        : []
  ) as RawRoute[];
  const out: RouteCandidate[] = [];
  for (const route of routes) {
    const coords = extractStepPath(route.steps);
    if (coords.length < 2) {
      continue;
    }
    const rawDist = Number(route.distance);
    const rawTime = Number(route.time ?? route.duration);
    out.push({
      coords,
      distanceM: Number.isFinite(rawDist) && rawDist > 0 ? rawDist : pathDist(coords),
      durationS: Number.isFinite(rawTime) && rawTime > 0 ? rawTime : 0,
    });
  }
  return out;
}

function extractRoute(res: unknown): Coord[] {
  return extractCandidates(res)[0]?.coords ?? [];
}

function routeStartHeadingRad(coords: Coord[]): number | null {
  if (coords.length < 2) {
    return null;
  }
  const p0 = coords[0]!;
  const mLng = planeScale(p0[1]);
  for (let i = 1; i < coords.length; i += 1) {
    const p = coords[i]!;
    const dx = (p[0] - p0[0]) * mLng;
    const dy = (p[1] - p0[1]) * M_LAT;
    if (Math.hypot(dx, dy) >= MIN_TANGENT_M || i === coords.length - 1) {
      // Navigation convention: East = dx, North = dy, clockwise from North.
      return Math.hypot(dx, dy) > 1e-3 ? Math.atan2(dx, dy) : null;
    }
  }
  return null;
}

function routeEndHeadingRad(coords: Coord[]): number | null {
  if (coords.length < 2) {
    return null;
  }
  const last = coords[coords.length - 1]!;
  const mLng = planeScale(last[1]);
  for (let i = coords.length - 2; i >= 0; i -= 1) {
    const p = coords[i]!;
    const dx = (last[0] - p[0]) * mLng;
    const dy = (last[1] - p[1]) * M_LAT;
    if (Math.hypot(dx, dy) >= MIN_TANGENT_M || i === 0) {
      return Math.hypot(dx, dy) > 1e-3 ? Math.atan2(dx, dy) : null;
    }
  }
  return null;
}

function computeCappedRmsMeters(anchors: HistoryTrackPoint[], coords: Coord[], capM = 600): number {
  const lng0 = anchors[0]!.gcjLng;
  const lat0 = anchors[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const sXY: Coord[] = coords.map(([lng, lat]) => [(lng - lng0) * mLng, (lat - lat0) * M_LAT]);
  let sumSq = 0;
  for (const p of anchors) {
    const d = Math.min(capM, minDistToPoly((p.gcjLng - lng0) * mLng, (p.gcjLat - lat0) * M_LAT, sXY));
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / anchors.length);
}

function countSharpTurnsPerKm(coords: Coord[]): number {
  if (coords.length < 3) {
    return 0;
  }
  const lng0 = coords[0]![0];
  const lat0 = coords[0]![1];
  const mLng = planeScale(lat0);
  const vectors: Array<[number, number]> = [];
  let ax = 0;
  let ay = 0;
  for (let i = 1; i < coords.length; i += 1) {
    const bx = (coords[i]![0] - lng0) * mLng;
    const by = (coords[i]![1] - lat0) * M_LAT;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len >= MIN_TURN_SEG_M || i === coords.length - 1) {
      if (len > 1e-3) {
        vectors.push([dx / len, dy / len]);
      }
      ax = bx;
      ay = by;
    }
  }
  let sharpTurns = 0;
  for (let i = 1; i < vectors.length; i += 1) {
    const a = vectors[i - 1]!;
    const b = vectors[i]!;
    const dot = clamp(a[0] * b[0] + a[1] * b[1], -1, 1);
    if (Math.acos(dot) > TURN_THRESHOLD_RAD) {
      sharpTurns += 1;
    }
  }
  return sharpTurns / Math.max(0.25, pathDist(coords) / 1000);
}

function stampConfidence(pt: HistoryTrackPoint, score: number): HistoryTrackPoint {
  const confidenceScore = clamp(score, 0.3, 0.98);
  return {
    ...pt,
    confidenceScore,
    confidence: confidenceScore >= CONFIDENCE_HIGH_THRESHOLD ? "high" : "inferred",
  };
}

function drivingBaseScore(stepM: number, stepDt: number): number {
  if (stepM <= 900 && stepDt <= 120_000) {
    return 0.88;
  }
  if (stepM <= 1800 && stepDt <= 240_000) {
    return 0.76;
  }
  if (stepM <= 4500 && stepDt <= 600_000) {
    return 0.58;
  }
  return 0.42;
}

function headingAlignmentCos(anchors: HistoryTrackPoint[], coords: Coord[]): number | null {
  let sum = 0;
  let count = 0;
  const startH = anchors[0]!.headingRad;
  const startAz = routeStartHeadingRad(coords);
  if (isFin(startH) && startAz !== null) {
    sum += Math.cos(startAz - startH);
    count += 1;
  }
  const endH = anchors[anchors.length - 1]!.headingRad;
  const endAz = routeEndHeadingRad(coords);
  if (isFin(endH) && endAz !== null) {
    sum += Math.cos(endAz - endH);
    count += 1;
  }
  return count > 0 ? sum / count : null;
}

function computeFitHeadingPrismBonus(anchors: HistoryTrackPoint[], coords: Coord[]): number {
  const rms = computeCappedRmsMeters(anchors, coords, 600);
  let bonus = rms <= 20 ? 0.04 : rms <= 60 ? 0.02 : rms > 140 ? -0.04 : 0;
  const align = headingAlignmentCos(anchors, coords);
  if (align !== null) {
    if (align >= 0.85) {
      bonus += 0.03;
    } else if (align < 0.35) {
      bonus -= 0.03;
    }
  }
  const obsDurationS = (anchors[anchors.length - 1]!.timestampMs - anchors[0]!.timestampMs) / 1000;
  if (obsDurationS > 0) {
    const impliedRoadSpeed = pathDist(coords) / obsDurationS;
    if (impliedRoadSpeed <= 36) {
      bonus += 0.01;
    } else if (impliedRoadSpeed > MAX_PRISM_SPEED_MPS) {
      bonus -= 0.04;
    }
  }
  return clamp(bonus, -0.08, 0.08);
}

function projectPts(anchors: HistoryTrackPoint[], coords: Coord[], scoreSpan: ScoreSpanFn): HistoryTrackPoint[] {
  const m = coords.length, n = anchors.length;
  if (m < 2 || n < 2) return anchors.slice();
  const cum = [0];
  for (let i = 1; i < m; i += 1) cum.push(cum[i - 1]! + pDist(coords[i - 1]!, coords[i]!));
  const total = cum[m - 1]!;
  if (total <= 1) return anchors.slice();
  let cur = 0, seg = 0;
  const aPos = [0];
  for (let k = 1; k < n - 1; k += 1) {
    let bestD = Infinity, bestI = cur;
    for (let i = cur; i < m; i += 1) {
      const d = pDist(coords[i]!, ll(anchors[k]!));
      if (d < bestD) { bestD = d; bestI = i; }
    }
    aPos.push(cum[(cur = bestI)]!);
  }
  aPos.push(total);
  return coords.map(([lng, lat], i) => {
    const d = cum[i]!;
    while (seg + 1 < n - 1 && aPos[seg + 1]! < d) seg += 1;
    const l = anchors[seg]!, r = anchors[seg + 1]!, span = aPos[seg + 1]! - aPos[seg]!;
    const f = span > 0 ? Math.max(0, Math.min(1, (d - aPos[seg]!) / span)) : 0;
    const pt = mkTrackPt(Math.round(l.timestampMs + (r.timestampMs - l.timestampMs) * f), lng, lat, f >= 1 ? r : l);
    return stampConfidence(pt, scoreSpan(l, r));
  });
}

function maxAdjacentCoordDist(coords: Coord[]): number {
  let maxD = 0;
  for (let i = 1; i < coords.length; i += 1) {
    maxD = Math.max(maxD, pDist(coords[i - 1]!, coords[i]!));
  }
  return maxD;
}

function classifyLegMode(pts: HistoryTrackPoint[]): "walking" | "driving" | null {
  if (pts.length < 2 || pts.every((p) => outOfChina(p.gcjLng, p.gcjLat))) {
    return null;
  }
  let totalD = 0;
  let maxStep = 0;
  let maxWalkSpeedKmh = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const d = ptDist(pts[i - 1]!, pts[i]!);
    const dt = Math.max(0, pts[i]!.timestampMs - pts[i - 1]!.timestampMs);
    totalD += d;
    maxStep = Math.max(maxStep, d);
    if (d >= 45 && dt >= 10_000) {
      maxWalkSpeedKmh = Math.max(maxWalkSpeedKmh, (d * 3.6) / (dt / 1000));
    }
  }
  if (totalD < 45 || maxStep > 120_000) {
    return null;
  }
  const totalDt = pts[pts.length - 1]!.timestampMs - pts[0]!.timestampMs;
  const overallKmh = totalDt >= 1000 ? (totalD * 3.6) / (totalDt / 1000) : 0;
  if (totalDt >= 1000 && overallKmh > 220) {
    return null;
  }
  if (totalD <= 2_200 && maxStep <= 1_200 && maxWalkSpeedKmh < 9.0 && (totalDt < 1000 || overallKmh < 7.0)) {
    return "walking";
  }
  return "driving";
}

function isDenseGrasp(pts: HistoryTrackPoint[]): boolean {
  return (
    pts.length >= 5 &&
    pts.length <= 200 &&
    pts.every((p, i) => !i || (p.timestampMs - pts[i - 1]!.timestampMs <= 45_000 && ptDist(pts[i - 1]!, p) <= 400))
  );
}

function minDistToPoly(px: number, py: number, poly: Coord[]): number {
  let minD = Infinity;
  for (let i = 1; i < poly.length; i += 1) {
    minD = Math.min(minD, segDist(px, py, poly[i - 1]![0], poly[i - 1]![1], poly[i]![0], poly[i]![1]));
  }
  return minD;
}

/** Rejects invalid navigation routes and keeps valid urban detours. */
export function passesFidelityGate(anchors: HistoryTrackPoint[], snapped: Coord[], maxCrossM = 220): boolean {
  if (anchors.length < 2 || snapped.length < 2) {
    return false;
  }
  if (snapped.some(([lng, lat]) => !isFin(lng) || !isFin(lat))) {
    return false;
  }
  const rawD = pathDist(anchors.map(ll));
  const snapD = pathDist(snapped);
  if (rawD > 1 && snapD < Math.max(15, rawD * 0.45)) {
    return false;
  }
  const isWalk = maxCrossM <= 120;
  const maxLen = isWalk ? Math.max(rawD * 3.6, rawD + 900) : Math.max(rawD * 8, rawD + 15_000);
  const maxEndOff = isWalk ? 600 : 2_500;
  if (snapD > maxLen) {
    return false;
  }
  if (
    pDist(ll(anchors[0]!), snapped[0]!) > maxEndOff ||
    pDist(ll(anchors[anchors.length - 1]!), snapped[snapped.length - 1]!) > maxEndOff
  ) {
    return false;
  }
  const lng0 = anchors[0]!.gcjLng;
  const lat0 = anchors[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const xy = (x: number, y: number): Coord => [(x - lng0) * mLng, (y - lat0) * M_LAT];
  const aXY = anchors.map((p) => xy(p.gcjLng, p.gcjLat));
  const sXY = snapped.map(([lng, lat]) => xy(lng, lat));
  const maxExcursion = Math.max(6_000, rawD * 2.5);
  return sXY.every(([px, py]) => minDistToPoly(px, py, aXY) <= maxExcursion);
}

function findUnvisitedLoops(coords: Coord[], rawAnchors: HistoryTrackPoint[]): Array<[number, number]> {
  const m = coords.length;
  if (m < 3) {
    return [];
  }
  const lng0 = coords[0]![0];
  const lat0 = coords[0]![1];
  const mLng = planeScale(lat0);
  const xy: Coord[] = coords.map(([lng, lat]) => [(lng - lng0) * mLng, (lat - lat0) * M_LAT]);
  const cum = [0];
  for (let k = 1; k < m; k += 1) {
    cum.push(cum[k - 1]! + Math.hypot(xy[k]![0] - xy[k - 1]![0], xy[k]![1] - xy[k - 1]![1]));
  }
  const anchorsXY: Coord[] = rawAnchors
    .filter((p) => p.gpsAccuracy === null || p.gpsAccuracy === undefined || p.gpsAccuracy <= 90)
    .map((p) => [(p.gcjLng - lng0) * mLng, (p.gcjLat - lat0) * M_LAT]);
  const loops: Array<[number, number]> = [];
  for (let i = 0; i < m - 2; ) {
    let bestJ = -1;
    const xi = xy[i]![0];
    const yi = xy[i]![1];
    for (let j = i + 2; j < m && cum[j]! - cum[i]! <= 8_500; j += 1) {
      const loopLen = cum[j]! - cum[i]!;
      const xj = xy[j]![0];
      const yj = xy[j]![1];
      const bridge = Math.hypot(xj - xi, yj - yi);
      if (loopLen < 200 || bridge > 95 || loopLen < bridge * 4.5) {
        continue;
      }
      const slice = xy.slice(i, j + 1);
      const visited = anchorsXY.some(
        ([ax, ay]) =>
          minDistToPoly(ax, ay, slice) <= 130
          && Math.hypot(ax - xi, ay - yi) > 200
          && Math.hypot(ax - xj, ay - yj) > 200,
      );
      if (!visited) {
        bestJ = j;
      }
    }
    if (bestJ >= 0) {
      loops.push([i, bestJ]);
      i = bestJ;
    } else {
      i += 1;
    }
  }
  return loops;
}

/** Removes self-loops that have no accurate raw anchor in their interior. */
export function pruneSelfLoops(coords: Coord[], rawAnchors: HistoryTrackPoint[]): Coord[] {
  const loops = findUnvisitedLoops(coords, rawAnchors);
  if (loops.length === 0) {
    return coords;
  }
  const out: Coord[] = [];
  let pos = 0;
  for (const [i, j] of loops) {
    for (let k = pos; k <= i; k += 1) {
      out.push(coords[k]!);
    }
    pos = j;
  }
  for (let k = pos; k < coords.length; k += 1) {
    out.push(coords[k]!);
  }
  return out;
}

function selectMacroViaPoints(rawCh: HistoryTrackPoint[], directCoords: Coord[]): HistoryTrackPoint[] {
  if (rawCh.length < 3) {
    return [];
  }
  const o = rawCh[0]!;
  const d = rawCh[rawCh.length - 1]!;
  const lng0 = o.gcjLng;
  const lat0 = o.gcjLat;
  const mLng = planeScale(lat0);
  const toXY = (lng: number, lat: number): Coord => [(lng - lng0) * mLng, (lat - lat0) * M_LAT];
  const lineXY: Coord[] = directCoords.length >= 2 ? directCoords.map(([x, y]) => toXY(x, y)) : [[0, 0], toXY(d.gcjLng, d.gcjLat)];
  const deviating = rawCh.slice(1, -1).filter((p) => {
    if (p.gpsAccuracy !== null && p.gpsAccuracy !== undefined && p.gpsAccuracy > 75) {
      return false;
    }
    if (ptDist(o, p) < 850 || ptDist(p, d) < 850) {
      return false;
    }
    const [px, py] = toXY(p.gcjLng, p.gcjLat);
    return minDistToPoly(px, py, lineXY) > 450;
  });
  if (deviating.length === 0) {
    return [];
  }
  const inner = rdp([o, ...deviating, d], 320).slice(1, -1);
  const spaced: HistoryTrackPoint[] = [];
  for (const p of inner) {
    if (spaced.every((prev) => ptDist(prev, p) >= 1100)) {
      spaced.push(p);
    }
  }
  return capPts(spaced, 6);
}

function chunkTrack(raw: HistoryTrackPoint[]): HistoryTrackPoint[][] {
  if (raw.length <= 120 && pathDist(raw.map(ll)) <= 80_000) {
    return [raw];
  }
  const chunks: HistoryTrackPoint[][] = [];
  let start = 0;
  let acc = 0;
  for (let i = 1; i < raw.length; i += 1) {
    acc += ptDist(raw[i - 1]!, raw[i]!);
    if (i - start >= 119 || acc >= 80_000 || i === raw.length - 1) {
      chunks.push(raw.slice(start, i + 1));
      start = i;
      acc = 0;
    }
  }
  return chunks;
}

function pickBestRoute(
  rawCh: HistoryTrackPoint[],
  candidates: RouteCandidate[],
  maxCrossM: number,
  historicalSamples: CorridorSample[],
  prevEndHeadingRad: number | null,
): Coord[] {
  const valid = candidates.filter((cand) => passesFidelityGate(rawCh, cand.coords, maxCrossM));
  if (valid.length === 0) {
    return [];
  }
  const startMs = rawCh[0]!.timestampMs;
  const endMs = rawCh[rawCh.length - 1]!.timestampMs;
  const obsDurationS = (endMs - startMs) / 1000;
  const startHeading = rawCh[0]!.headingRad;
  const endHeading = rawCh[rawCh.length - 1]!.headingRad;
  let bestCoords: Coord[] = [];
  let bestScore = Infinity;

  for (const cand of valid) {
    const impliedRoadSpeed = obsDurationS > 0 ? cand.distanceM / obsDurationS : 0;
    const prismPenalty = obsDurationS > 0 && impliedRoadSpeed > MAX_PRISM_SPEED_MPS
      ? 220 + (impliedRoadSpeed - MAX_PRISM_SPEED_MPS) * 8
      : 0;
    const rms = computeCappedRmsMeters(rawCh, cand.coords, 600);
    const startAz = routeStartHeadingRad(cand.coords);
    const endAz = routeEndHeadingRad(cand.coords);
    let headingPenalty = 0;
    if (isFin(startHeading) && startAz !== null) {
      headingPenalty += 38 * (1 - Math.cos(startAz - startHeading));
    }
    if (isFin(endHeading) && endAz !== null) {
      headingPenalty += 38 * (1 - Math.cos(endAz - endHeading));
    }
    const turnPenalty = 18 * countSharpTurnsPerKm(cand.coords);
    const adjBonus = prevEndHeadingRad !== null && startAz !== null ? -16 * Math.cos(startAz - prevEndHeadingRad) : 0;
    const timePenalty = cand.durationS > 0 && obsDurationS > 0 ? 35 * Math.abs(Math.log(cand.durationS / obsDurationS)) : 0;
    const historySupportRatio = historicalSamples.length > 0
      ? computeCorridorSupport(cand.coords, historicalSamples, startMs, endMs)
      : 0;
    const historyBonus = -45 * historySupportRatio;
    const loopPenalty = 260 * findUnvisitedLoops(cand.coords, rawCh).length;
    const score = rms + prismPenalty + headingPenalty + turnPenalty + adjBonus + timePenalty + historyBonus + loopPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestCoords = cand.coords;
    }
  }
  return bestCoords.length >= 2 ? pruneSelfLoops(bestCoords, rawCh) : bestCoords;
}

async function runWalk(
  amap: AMapNamespace,
  anchors: HistoryTrackPoint[],
  req: ReqFn,
  proxyCtx: ProxyFetchCtx | null,
): Promise<Coord[]> {
  const out: Coord[] = [];
  for (let i = 0; i < anchors.length - 1; i += 1) {
    const a = anchors[i]!;
    const b = anchors[i + 1]!;
    const a6 = ll6(a);
    const b6 = ll6(b);
    const c = await req(cacheKey("walking", [a, b]), "AMap.Walking", (done) =>
      typeof amap.Walking === "function"
        ? new amap.Walking({ hideMarkers: true }).search(a6, b6, (st, res) => {
            if (st === "complete") {
              done(extractRoute(res), null);
            } else if (proxyCtx && isScriptLoadFailure(st, res)) {
              void fetchProxyDirection(proxyCtx, "v3/direction/walking", {
                origin: `${a6[0]},${a6[1]}`,
                destination: `${b6[0]},${b6[1]}`,
              }).then((fb) => (fb.ok ? done(extractRoute(fb.data), null) : done([], fb.err)));
            } else {
              done([], toQuotaErrorPayload(st, res));
            }
          })
        : done([], null),
    );
    if (c.length < 2) {
      return [];
    }
    out.push(...(out.length ? c.slice(1) : c));
  }
  return out;
}

function runGrasp(amap: AMapNamespace, pts: HistoryTrackPoint[], req: ReqFn): Promise<Coord[]> {
  const t0 = pts[0]!.timestampMs;
  const payload: AMapGraspRoadPoint[] = pts.map((p, i) => {
    const pr = pts[Math.max(0, i - 1)]!;
    const nx = pts[Math.min(pts.length - 1, i + 1)]!;
    const sp = Math.round((ptDist(pr, nx) * 3.6) / Math.max(1, (nx.timestampMs - pr.timestampMs) / 1000));
    const ag = (Math.round((Math.atan2((nx.gcjLng - pr.gcjLng) * Math.cos((pr.gcjLat * Math.PI) / 180), nx.gcjLat - pr.gcjLat) * 180) / Math.PI) + 360) % 360;
    return { x: p.gcjLng, y: p.gcjLat, sp, ag, tm: i ? Math.max(1, Math.round((p.timestampMs - t0) / 1000)) : Math.floor(p.timestampMs / 1000) };
  });
  return req(cacheKey("grasp", pts), "AMap.GraspRoad", (done) =>
    typeof amap.GraspRoad === "function"
      ? new amap.GraspRoad().driving(payload, (err, res) => {
          const raw = !err ? ((res as { data?: { points?: unknown[] } } | null)?.data?.points ?? []) : [];
          done(raw.map(toCoord).filter((x): x is Coord => x !== null), err ? toQuotaErrorPayload("error", err) : null);
        })
      : done([], null),
  );
}

async function callDrivingCandidates(
  amap: AMapNamespace,
  req: ReqFn,
  key: string,
  rawCh: HistoryTrackPoint[],
  waypoints: Coord[],
  policy: number,
  historicalSamples: CorridorSample[],
  chunkPrevHeading: number | null,
  proxyCtx: ProxyFetchCtx | null,
): Promise<Coord[]> {
  const origin = ll6(rawCh[0]!);
  const dest = ll6(rawCh[rawCh.length - 1]!);
  const wp6 = waypoints.map(coord6);
  const opts = wp6.length > 0 ? { waypoints: wp6 } : {};
  return req(key, "AMap.Driving", (done) =>
    typeof amap.Driving === "function"
      ? new amap.Driving({ policy, hideMarkers: true }).search(
          origin,
          dest,
          opts,
          (st, res) => {
            if (st === "complete") {
              done(pickBestRoute(rawCh, extractCandidates(res), 220, historicalSamples, chunkPrevHeading), null);
            } else if (proxyCtx && isScriptLoadFailure(st, res)) {
              const query: Record<string, string> = {
                origin: `${origin[0]},${origin[1]}`,
                destination: `${dest[0]},${dest[1]}`,
                strategy: String(policy),
                ferry: "0",
                ...(wp6.length > 0 ? { waypoints: wp6.map(([x, y]) => `${x},${y}`).join(";") } : {}),
              };
              void fetchProxyDirection(proxyCtx, "v3/direction/driving", query).then((fb) =>
                fb.ok
                  ? done(pickBestRoute(rawCh, extractCandidates(fb.data), 220, historicalSamples, chunkPrevHeading), null)
                  : done([], fb.err),
              );
            } else {
              done([], toQuotaErrorPayload(st, res));
            }
          },
        )
      : done([], null),
  );
}

function projectDriveSegment(
  rawCh: HistoryTrackPoint[],
  c: Coord[],
  historicalSamples: CorridorSample[],
  usedVirtual: boolean,
): { pts: HistoryTrackPoint[]; historyAssisted: boolean } {
  const historySupportRatio = historicalSamples.length > 0
    ? computeCorridorSupport(c, historicalSamples, rawCh[0]!.timestampMs, rawCh[rawCh.length - 1]!.timestampMs)
    : 0;
  const historyAssisted = historySupportRatio >= HISTORY_ASSIST_MIN_SUPPORT || usedVirtual;
  const bonus = computeFitHeadingPrismBonus(rawCh, c);
  const rawD = pathDist(rawCh.map(ll));
  const snapD = pathDist(c);
  const detourRatio = rawD > 1 ? snapD / rawD : 1;
  const obsDurationS = (rawCh[rawCh.length - 1]!.timestampMs - rawCh[0]!.timestampMs) / 1000;
  const impliedRoadSpeed = obsDurationS > 0 ? snapD / obsDurationS : 0;
  const lng0 = rawCh[0]!.gcjLng;
  const lat0 = rawCh[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const sXY: Coord[] = c.map(([lng, lat]) => [(lng - lng0) * mLng, (lat - lat0) * M_LAT]);
  const anchorDist = new Map<HistoryTrackPoint, number>();
  for (const p of rawCh) {
    anchorDist.set(p, minDistToPoly((p.gcjLng - lng0) * mLng, (p.gcjLat - lat0) * M_LAT, sXY));
  }
  const pts = projectPts(rawCh, c, (l, r) => {
    const stepM = ptDist(l, r);
    const stepDt = Math.max(0, r.timestampMs - l.timestampMs);
    let sc = drivingBaseScore(stepM, stepDt) + 0.35 * historySupportRatio + bonus;
    if ((anchorDist.get(l) ?? 0) > 260 || (anchorDist.get(r) ?? 0) > 260) {
      sc -= 0.14;
    }
    if (stepM > 1200 && detourRatio > 2.6) {
      sc -= 0.24;
    } else if (stepM > 1200 && detourRatio > 1.85) {
      sc -= 0.16;
    }
    if (impliedRoadSpeed > MAX_PRISM_SPEED_MPS) {
      sc -= 0.18;
    }
    return sc;
  });
  return { pts, historyAssisted };
}

async function runDrive(
  amap: AMapNamespace,
  raw: HistoryTrackPoint[],
  req: ReqFn,
  historicalSamples: CorridorSample[],
  initialPrevHeadingRad: number | null,
  proxyCtx: ProxyFetchCtx | null,
): Promise<SubSnapResult | null> {
  if (raw.length < 2) {
    return null;
  }
  const multiPolicy = amap.DrivingPolicy?.MULTI_POLICIES ?? 5;
  const leastTimePolicy = amap.DrivingPolicy?.LEAST_TIME ?? 0;
  const out: HistoryTrackPoint[] = [];
  let matched = false;
  let historyAssisted = false;
  let prevEndHeadingRad = initialPrevHeadingRad;
  for (const rawCh of chunkTrack(raw)) {
    if (rawCh.length < 2) {
      continue;
    }
    const o = rawCh[0]!;
    const d = rawCh[rawCh.length - 1]!;
    const chunkPrevHeading = prevEndHeadingRad;
    const cDirect = await callDrivingCandidates(amap, req, cacheKey("driving8", [o, d]), rawCh, [], multiPolicy, historicalSamples, chunkPrevHeading, proxyCtx);
    const vias = selectMacroViaPoints(rawCh, cDirect);
    let c = cDirect;
    if (vias.length > 0) {
      const cVia = await callDrivingCandidates(amap, req, cacheKey("driving8-via", [o, ...vias, d]), rawCh, vias.map(ll), multiPolicy, historicalSamples, chunkPrevHeading, proxyCtx);
      if (
        cVia.length >= 2
        && (cDirect.length < 2
          || (computeCappedRmsMeters(rawCh, cVia, 800) + 50 < computeCappedRmsMeters(rawCh, cDirect, 800)
            && pathDist(cVia) <= Math.max(pathDist(cDirect) * 1.65, pathDist(rawCh.map(ll)) * 1.7)))
      ) {
        c = cVia;
      }
    }
    if (c.length < 2) {
      if (vias.length === 0) {
        c = await callDrivingCandidates(amap, req, cacheKey("driving8-lt", [o, d]), rawCh, [], leastTimePolicy, historicalSamples, chunkPrevHeading, proxyCtx);
      } else {
        const stops = [o, ...vias, d];
        const pairOut: HistoryTrackPoint[] = [];
        for (let k = 0; k < stops.length - 1; k += 1) {
          const sa = stops[k]!;
          const sb = stops[k + 1]!;
          const pi0 = Math.max(0, rawCh.indexOf(sa));
          const pi1 = rawCh.indexOf(sb, pi0);
          const pairRaw = pi1 > pi0 ? rawCh.slice(pi0, pi1 + 1) : [sa, sb];
          const pairCoords = await callDrivingCandidates(amap, req, cacheKey("driving8-pair", [sa, sb]), pairRaw, [], leastTimePolicy, historicalSamples, prevEndHeadingRad, proxyCtx);
          let pairPts: HistoryTrackPoint[];
          if (pairCoords.length >= 2 && passesFidelityGate(pairRaw, pairCoords, 220)) {
            matched = true;
            const seg = projectDriveSegment(pairRaw, pairCoords, historicalSamples, false);
            historyAssisted ||= seg.historyAssisted;
            pairPts = seg.pts;
            prevEndHeadingRad = routeEndHeadingRad(pairCoords);
          } else {
            pairPts = fitClothoidTrack(pairRaw);
            prevEndHeadingRad = null;
          }
          pairOut.push(...(pairOut.length ? pairPts.slice(1) : pairPts));
        }
        out.push(...(out.length ? pairOut.slice(1) : pairOut));
        continue;
      }
    }
    const ok = passesFidelityGate(rawCh, c, 220);
    matched ||= ok;
    let pts: HistoryTrackPoint[];
    if (ok) {
      const seg = projectDriveSegment(rawCh, c, historicalSamples, false);
      historyAssisted ||= seg.historyAssisted;
      pts = seg.pts;
      prevEndHeadingRad = routeEndHeadingRad(c);
    } else {
      pts = fitClothoidTrack(rawCh);
      prevEndHeadingRad = null;
    }
    out.push(...(out.length ? pts.slice(1) : pts));
  }
  return matched && out.length >= 2 ? { points: out, historyAssisted, endHeadingRad: prevEndHeadingRad } : null;
}

async function snapLeg(
  amap: AMapNamespace,
  leg: HistoryTripLeg,
  active: () => boolean,
  req: ReqFn,
  historicalSamples: CorridorSample[],
  proxyCtx: ProxyFetchCtx | null,
): Promise<SnapLegResult | null> {
  const anchors = leg.anchors ?? leg.points;
  const n = anchors.length;
  if (n < 2) {
    return null;
  }
  const workAnchors: HistoryTrackPoint[] = [anchors[0]!];
  for (let i = 1; i < n - 1; i += 1) {
    if (ptDist(workAnchors[workAnchors.length - 1]!, anchors[i]!) >= 35) {
      workAnchors.push(anchors[i]!);
    }
  }
  workAnchors.push(anchors[n - 1]!);
  const mode = classifyLegMode(workAnchors);
  if (!mode || !active()) {
    return null;
  }
  if (mode === "walking") {
    const wa = capPts(rdp(workAnchors, 25), 5);
    const wc = wa.length >= 2 ? await runWalk(amap, wa, req, proxyCtx) : [];
    if (passesFidelityGate(workAnchors, wc, 120)) {
      const rms = computeCappedRmsMeters(workAnchors, wc, 600);
      const pts = projectPts(workAnchors, wc, (l, r) => {
        const stepDt = Math.max(0, r.timestampMs - l.timestampMs);
        const stepM = ptDist(l, r);
        if (stepDt <= 480_000 && stepM <= 800) {
          return clamp(0.86 + (rms <= 15 ? 0.06 : rms <= 40 ? 0.02 : -0.04), 0.8, 0.92);
        }
        return clamp(0.62 + (rms <= 20 ? 0.04 : rms <= 60 ? 0.01 : -0.04), 0.3, 0.98);
      });
      return { points: pts, historyAssisted: false };
    }
    if (!active()) {
      return null;
    }
    const driveRes = await runDrive(amap, workAnchors, req, historicalSamples, null, proxyCtx);
    return driveRes ? { points: driveRes.points, historyAssisted: driveRes.historyAssisted } : null;
  }
  const gc = isDenseGrasp(workAnchors) ? await runGrasp(amap, workAnchors, req) : [];
  if (
    gc.length >= 2 &&
    maxAdjacentCoordDist(gc) <= 180 &&
    computeCappedRmsMeters(workAnchors, gc, 600) <= 120 &&
    passesFidelityGate(workAnchors, gc, 220)
  ) {
    const rms = computeCappedRmsMeters(workAnchors, gc, 600);
    const graspScore = clamp(0.94 + (rms <= 15 ? 0.04 : rms <= 40 ? 0.01 : rms <= 100 ? -0.02 : -0.04), 0.9, 0.98);
    return { points: projectPts(workAnchors, gc, () => graspScore), historyAssisted: false };
  }
  if (!active()) {
    return null;
  }
  const driveRes = await runDrive(amap, workAnchors, req, historicalSamples, null, proxyCtx);
  return driveRes ? { points: driveRes.points, historyAssisted: driveRes.historyAssisted } : null;
}

function formatDiagError(err: GeocoderErrorInfo | string): string | null {
  const code = typeof err === "string" ? err.trim() : String(err.infocode || err.info || err.message || "").trim();
  if (!code || code === "no_data" || code === "NO_DATA") {
    return null;
  }
  if (code.includes("[object Event]")) {
    return "高德算路脚本被浏览器拦截（请重启 HA 更新代理）";
  }
  return `高德算路异常 (${code})`;
}

/** Matches trip legs to AMap roads with telemetry, history, and confidence scores. */
export class RoadSnapService {
  private readonly _b: GeocoderDailyBudget;
  private readonly _c: PersistentLruCache<Coord[]>;
  private readonly _q: SerialQuotaQueue;
  private readonly _n: () => number;
  private readonly _tm: number;
  private _diag: string | null = null;

  constructor(opts: RoadSnapServiceOptions = {}) {
    const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this._n = opts.now ?? (() => Date.now());
    this._tm = opts.timeoutMs ?? ROAD_SNAP_TIMEOUT_MS;
    this._c = new PersistentLruCache<Coord[]>(
      storage,
      ROAD_SNAP_CACHE_STORAGE_KEY,
      opts.ttlMs ?? ROAD_SNAP_CACHE_TTL_MS,
      opts.maxEntries ?? ROAD_SNAP_CACHE_MAX_ENTRIES,
    );
    this._q = new SerialQuotaQueue(opts.minIntervalMs ?? ROAD_SNAP_MIN_INTERVAL_MS);
    this._b =
      opts.budget ??
      new GeocoderDailyBudget({
        storage,
        storageKey: ROAD_SNAP_BUDGET_STORAGE_KEY,
        dailyCap: opts.dailyCap ?? DEFAULT_DAILY_ROAD_SNAP_CAP,
        defaultCap: DEFAULT_DAILY_ROAD_SNAP_CAP,
        maxCap: MAX_DAILY_ROAD_SNAP_CAP,
        now: () => new Date(this._n()),
      });
    if (opts.budget && opts.dailyCap !== undefined) {
      this._b.setDailyCap(opts.dailyCap);
    }
  }

  getBudgetStatus(): GeocoderBudgetStatus {
    return this._b.getStatus();
  }

  getLastDiagnostic(): string | null {
    return this._diag;
  }

  configure(options: { dailyCap?: number }): void {
    if ("dailyCap" in options) {
      this._b.setDailyCap(options.dailyCap);
    }
  }

  clearPending(): void {
    this._q.clearPending();
  }

  async snapLegs(input: SnapLegsInput): Promise<HistoryTripLeg[]> {
    const {
      amap,
      enableRoadSnap,
      legs,
      trackerEntries,
      historicalSamples = [],
      coordType = "wgs84",
      amapKey,
      serviceHost,
    } = input;
    this._diag = null;
    if (!enableRoadSnap || !amap || legs.length === 0) {
      return legs;
    }
    const rawHost =
      serviceHost ||
      (typeof window !== "undefined" ? window._AMapSecurityConfig?.serviceHost : "") ||
      "";
    const host = normalizeServiceHost(rawHost);
    const key = (
      amapKey ||
      (amap as { getConfig?: () => { key?: string } }).getConfig?.().key ||
      ""
    ).trim();
    const proxyCtx = host && key ? { host, key, timeoutMs: Math.max(1000, this._tm - 500) } : null;
    const epoch = this._q.epoch;
    const req: ReqFn = async (key, plugin, exec) => {
      const hit = this._c.get(key, this._n());
      if (hit) {
        return hit;
      }
      const c = await this._req(amap, plugin, epoch, exec);
      if (c.length >= 2) {
        this._c.set(key, roundPts(c), this._n());
      }
      return c;
    };
    const out: HistoryTripLeg[] = [];
    let anySnapped = false;
    for (const leg of legs) {
      if (epoch !== this._q.epoch) {
        return legs;
      }
      const baseAnchors = leg.anchors ?? leg.points;
      const legEntries = trackerEntries?.length
        ? trackerEntries.filter((e) => e.timestampMs >= leg.startMs - TRACKER_MATCH_PAD_MS && e.timestampMs <= leg.endMs + TRACKER_MATCH_PAD_MS)
        : [];
      let inputLeg = leg;
      if (legEntries.length > 0) {
        const enriched = smoothTrackRts(mergeTrackerTelemetry(baseAnchors, legEntries, coordType));
        inputLeg = { ...leg, anchors: enriched, points: fitClothoidTrack(enriched) };
      }
      const res = await snapLeg(amap, inputLeg, () => epoch === this._q.epoch, req, historicalSamples, proxyCtx);
      if (epoch !== this._q.epoch) {
        return legs;
      }
      if (res) {
        anySnapped = true;
        out.push({
          ...leg,
          anchors: inputLeg.anchors ?? leg.points,
          points: res.points,
          ...(res.historyAssisted ? { historyAssisted: true } : {}),
        });
      } else {
        out.push(leg);
      }
    }
    if (anySnapped) {
      this._diag = null;
    }
    return out;
  }

  private _req(amap: AMapNamespace, plugin: "AMap.Driving" | "AMap.Walking" | "AMap.GraspRoad", epoch: number, exec: (done: DoneFn) => void): Promise<Coord[]> {
    const q = this._q, b = this._b, tm = this._tm;
    return new Promise((resolve) => {
      let settled = false;
      const cancel = () => {
        if (!settled) {
          settled = true;
          resolve([]);
        }
      };
      const alive = () => !settled && epoch === q.epoch;
      const recordLimitDiag = () => {
        this._diag = b.getStatus().locked ? "高德算路配额保护已触发" : "今日浏览器贴路次数已达上限";
      };
      q.enqueue(
        epoch,
        async () => {
          if (!alive()) return cancel();
          if (!b.canConsume()) {
            recordLimitDiag();
            return cancel();
          }
          if (!(await q.waitRateLimit(epoch)) || !alive()) return cancel();
          if (!b.canConsume()) {
            recordLimitDiag();
            return cancel();
          }
          try {
            await loadAllowedPlugins(amap, [plugin], { enableGeocoder: false, enableZoneEdit: false, isAdmin: false, enableRoadSnap: true }, tm);
          } catch (err) {
            const payload = toQuotaErrorPayload("error", err);
            const msg = formatDiagError(payload);
            if (msg) this._diag = msg;
            b.recordRemoteError(payload);
            return cancel();
          }
          if (!alive()) return cancel();
          if (!b.consume()) {
            recordLimitDiag();
            return cancel();
          }
          q.markInvoked();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done: DoneFn = (c, err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            q.unregisterCancel(cancel);
            if (err) {
              b.recordRemoteError(err);
              const msg = formatDiagError(err);
              if (msg) this._diag = msg;
            }
            resolve(c);
          };
          q.registerCancel(cancel);
          timer = setTimeout(() => done([], null), tm);
          try {
            exec(done);
          } catch (err) {
            done([], toQuotaErrorPayload("error", err));
          }
        },
        cancel,
      );
    });
  }
}
