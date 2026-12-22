import { clamp, round } from "es-toolkit";
import { version as CARD_VERSION } from "../../package.json";
import { DEFAULT_DAILY_ROAD_SNAP_CAP, MAX_DAILY_ROAD_SNAP_CAP } from "../config/schema";
import { computeCorridorSupport, type CorridorSample } from "../data/corridor-memory";
import { maxTrackSpreadMeters, type HistoryTrackPoint, type HistoryTripLeg, type NormalizedHistoryEntry } from "../data/history";
import { fitClothoidTrack } from "../geo/clothoid";
import { haversineDistanceMeters, outOfChina } from "../geo/coord-transform";
import { mergeTrackerTelemetry, smoothTrackRts } from "../geo/kinematics";
import { mkTrackPt, planeScale, ptDist, segDist } from "../geo/spline";
import type { AMapGraspRoadPoint, AMapNamespace } from "../types/amap";
import type { CoordType } from "../types/config";
import { GeocoderDailyBudget, type GeocoderBudgetStatus, type GeocoderErrorInfo, type StorageLike } from "./geocoder-budget";
import { fetchAmapRaw } from "./http-client";
import { loadAllowedPlugins } from "./plugin-allowlist";
import { PersistentLruCache, SerialQuotaQueue, defaultStorage, toQuotaErrorPayload } from "./quota-cache";
import { normalizeServiceHost } from "./sdk-loader";

export const ROAD_SNAP_CACHE_STORAGE_KEY = `ha-amap-card:road-snap-cache:v${CARD_VERSION}`;
export const ROAD_SNAP_BUDGET_STORAGE_KEY = "ha-amap-card:road-snap-budget:v5";
export const ROAD_SNAP_CACHE_TTL_MS = 86_400_000;
export const ROAD_SNAP_CACHE_MAX_ENTRIES = 80;
export const ROAD_SNAP_MIN_INTERVAL_MS = 220;
export const ROAD_SNAP_TIMEOUT_MS = 10_000;

const M_LAT = 111_320;
const TURN_THRESHOLD_RAD = (55 * Math.PI) / 180;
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

export interface MacroViaPoint {
  anchor: HistoryTrackPoint;
  queryCoord: Coord;
}

export interface MacroViaSpec extends MacroViaPoint {
  alt?: MacroViaPoint;
}

export interface LoopEnvelope {
  sA: number;
  sB: number;
}

interface PolySample {
  x: number;
  y: number;
  lng: number;
  lat: number;
  s: number;
  tx: number;
  ty: number;
}

interface SampledPoly {
  samples: PolySample[];
  cum: number[];
  totalLen: number;
  lng0: number;
  lat0: number;
  mLng: number;
}

interface RawLoopInterval {
  u: number;
  v: number;
  tight?: boolean;
  wide?: boolean;
}

const ll = (p: HistoryTrackPoint): Coord => [p.gcjLng, p.gcjLat];
const coord6 = ([x, y]: Coord): Coord => [round(x, 6), round(y, 6)];
const ll6 = (p: HistoryTrackPoint): Coord => [round(p.gcjLng, 6), round(p.gcjLat, 6)];
const pDist = (a: Coord, b: Coord) => haversineDistanceMeters(a[0], a[1], b[0], b[1]);
const pathDist = (c: Coord[]) => c.reduce((s, p, i) => (i ? s + pDist(c[i - 1]!, p) : 0), 0);
const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const roundPts = (c: Coord[]): Coord[] => c.map(([x, y]) => [round(x, 5), round(y, 5)]);
const fmtCoord = (lng: number, lat: number) => `${lng.toFixed(4)},${lat.toFixed(4)}`;
const cacheKey = (m: string, a: HistoryTrackPoint[]) => `${m}:${a.map((p) => fmtCoord(p.gcjLng, p.gcjLat)).join(";")}`;
const cacheKeyCoords = (m: string, c: Coord[]) => `${m}:${c.map(([lng, lat]) => fmtCoord(lng, lat)).join(";")}`;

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
  try {
    const resp = await fetchAmapRaw<Record<string, unknown>>(`${ctx.host}/${subpath}`, {
      query: {
        platform: "JS",
        s: "rsv3",
        logversion: "2.0",
        sdkversion: "2.0",
        key: ctx.key,
        ...query,
      },
      credentials: "same-origin",
      timeout: ctx.timeoutMs,
    });
    if (!resp.ok) {
      return { ok: false, err: `HTTP_${resp.status}` };
    }
    const data = (resp._data !== undefined ? resp._data : await resp.json()) as Record<string, unknown>;
    return String(data?.status) === "1"
      ? { ok: true, data }
      : { ok: false, err: toQuotaErrorPayload("error", data) };
  } catch (err) {
    return { ok: false, err: toQuotaErrorPayload("error", err) };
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

function capArr<T>(items: T[], max: number): T[] {
  return items.length <= max ? items : Array.from({ length: max }, (_, i) => items[Math.round((i * (items.length - 1)) / (max - 1))]!);
}

const capPts = (pts: HistoryTrackPoint[], max: number): HistoryTrackPoint[] => capArr(pts, max);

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
    const f = span > 0 ? clamp((d - aPos[seg]!) / span, 0, 1) : 0;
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

function dedupeCoords(coords: Coord[]): Coord[] {
  const out: Coord[] = [];
  for (const pt of coords) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6) {
      out.push(pt);
    }
  }
  return out;
}

function computeCumArc(coords: Coord[]): number[] {
  const cum = [0];
  for (let i = 1; i < coords.length; i += 1) {
    cum.push(cum[i - 1]! + pDist(coords[i - 1]!, coords[i]!));
  }
  return cum;
}

function arcSegIndex(cum: number[], s: number): number {
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid]! <= s) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function pointAtArc(coords: Coord[], cum: number[], s: number): Coord {
  const n = coords.length;
  if (n === 0) {
    return [0, 0];
  }
  const total = cum[n - 1]!;
  if (n === 1 || s <= 0 || total <= 0) {
    return coords[0]!;
  }
  if (s >= total) {
    return coords[n - 1]!;
  }
  const i = arcSegIndex(cum, s);
  const s0 = cum[i]!;
  const span = cum[i + 1]! - s0;
  const f = span > 0 ? clamp((s - s0) / span, 0, 1) : 0;
  const a = coords[i]!;
  const b = coords[i + 1]!;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

function prefixToArc(coords: Coord[], cum: number[], s: number): Coord[] {
  if (coords.length === 0) {
    return [];
  }
  const total = cum[coords.length - 1]!;
  if (s <= 0) {
    return [coords[0]!];
  }
  if (s >= total) {
    return coords.slice();
  }
  const out: Coord[] = [];
  for (let i = 0; i < coords.length && cum[i]! < s; i += 1) {
    out.push(coords[i]!);
  }
  out.push(pointAtArc(coords, cum, s));
  return dedupeCoords(out);
}

function suffixFromArc(coords: Coord[], cum: number[], s: number): Coord[] {
  if (coords.length === 0) {
    return [];
  }
  const total = cum[coords.length - 1]!;
  if (s <= 0) {
    return coords.slice();
  }
  if (s >= total) {
    return [coords[coords.length - 1]!];
  }
  const out: Coord[] = [pointAtArc(coords, cum, s)];
  for (let i = 0; i < coords.length; i += 1) {
    if (cum[i]! > s) {
      out.push(coords[i]!);
    }
  }
  return dedupeCoords(out);
}

function slicePolylineByArc(coords: Coord[], cum: number[], sA: number, sB: number): Coord[] {
  const out: Coord[] = [pointAtArc(coords, cum, sA)];
  for (let i = 0; i < coords.length; i += 1) {
    const s = cum[i]!;
    if (s > sA && s < sB) {
      out.push(coords[i]!);
    }
  }
  out.push(pointAtArc(coords, cum, sB));
  return dedupeCoords(out);
}

function headingAtArc(coords: Coord[], cum: number[], s: number, windowM = 35): number | null {
  if (coords.length < 2) {
    return null;
  }
  const total = cum[coords.length - 1]!;
  const pA = pointAtArc(coords, cum, Math.max(0, s - windowM));
  const pB = pointAtArc(coords, cum, Math.min(total, s + windowM));
  const dx = (pB[0] - pA[0]) * planeScale(pA[1]);
  const dy = (pB[1] - pA[1]) * M_LAT;
  return Math.hypot(dx, dy) > 1e-3 ? Math.atan2(dx, dy) : null;
}

function samplePolyline(coords: Coord[]): SampledPoly | null {
  if (coords.length < 2) {
    return null;
  }
  const cum = computeCumArc(coords);
  const totalLen = cum[cum.length - 1]!;
  if (totalLen < 1) {
    return null;
  }
  const lng0 = coords[0]![0];
  const lat0 = coords[0]![1];
  const mLng = planeScale(lat0);
  const stride = Math.max(20, totalLen / 1800);
  const count = Math.min(1800, Math.max(1, Math.ceil(totalLen / stride)));
  const samples: PolySample[] = [];
  for (let i = 0; i <= count; i += 1) {
    const s = i === count ? totalLen : (i * totalLen) / count;
    const [lng, lat] = pointAtArc(coords, cum, s);
    samples.push({ x: (lng - lng0) * mLng, y: (lat - lat0) * M_LAT, lng, lat, s, tx: 0, ty: 0 });
  }
  const n = samples.length;
  for (let i = 0; i < n; i += 1) {
    let a = i;
    while (a > 0 && samples[i]!.s - samples[a]!.s < 18) {
      a -= 1;
    }
    let b = i;
    while (b < n - 1 && samples[b]!.s - samples[i]!.s < 18) {
      b += 1;
    }
    const dx = samples[b]!.x - samples[a]!.x;
    const dy = samples[b]!.y - samples[a]!.y;
    const len = Math.hypot(dx, dy);
    if (len > 1e-3) {
      samples[i]!.tx = dx / len;
      samples[i]!.ty = dy / len;
    }
  }
  return { samples, cum, totalLen, lng0, lat0, mLng };
}

function segIntersect2D(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): { x: number; y: number } | null {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) {
    return null;
  }
  const qpx = cx - ax;
  const qpy = cy - ay;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { x: ax + t * rx, y: ay + t * ry };
  }
  return null;
}

function nudgeViaToForwardCarriageway(
  p: HistoryTrackPoint,
  headingRad: number | null,
  turnDeg: number,
  len1: number,
  len2: number,
  speedMps: number,
): Coord {
  if (
    headingRad === null ||
    outOfChina(p.gcjLng, p.gcjLat) ||
    turnDeg > 20 ||
    len1 < 220 ||
    len2 < 220 ||
    speedMps < 7.5
  ) {
    return ll(p);
  }
  // Offset only the query point +7 m to the right of clockwise-from-North heading.
  const eastOffset = 7 * Math.cos(headingRad);
  const northOffset = -7 * Math.sin(headingRad);
  return [p.gcjLng + eastOffset / planeScale(p.gcjLat), p.gcjLat + northOffset / M_LAT];
}

/** Selects mid-corridor driving waypoints that prefer straight segments over sharp bends. */
export function selectMacroViaSpecs(rawCh: HistoryTrackPoint[], directCoords: Coord[]): MacroViaSpec[] {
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
  interface ViaCand {
    idx: number;
    anchor: HistoryTrackPoint;
    devDistM: number;
    turnDeg: number;
    queryCoord: Coord;
  }
  const deviating: ViaCand[] = [];
  for (let idx = 1; idx < rawCh.length - 1; idx += 1) {
    const p = rawCh[idx]!;
    if (p.gpsAccuracy !== null && p.gpsAccuracy !== undefined && p.gpsAccuracy > 75) {
      continue;
    }
    if (ptDist(o, p) < 850 || ptDist(p, d) < 850) {
      continue;
    }
    const [px, py] = toXY(p.gcjLng, p.gcjLat);
    const devDistM = minDistToPoly(px, py, lineXY);
    if (devDistM <= 450) {
      continue;
    }
    let prevI = idx - 1;
    while (prevI > 0 && ptDist(rawCh[prevI]!, p) < 180) {
      prevI -= 1;
    }
    let nextI = idx + 1;
    while (nextI < rawCh.length - 1 && ptDist(p, rawCh[nextI]!) < 180) {
      nextI += 1;
    }
    const mLngLocal = planeScale(p.gcjLat);
    const dx1 = (p.gcjLng - rawCh[prevI]!.gcjLng) * mLngLocal;
    const dy1 = (p.gcjLat - rawCh[prevI]!.gcjLat) * M_LAT;
    const dx2 = (rawCh[nextI]!.gcjLng - p.gcjLng) * mLngLocal;
    const dy2 = (rawCh[nextI]!.gcjLat - p.gcjLat) * M_LAT;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const dot = len1 > 1e-3 && len2 > 1e-3 ? clamp((dx1 * dx2 + dy1 * dy2) / (len1 * len2), -1, 1) : 1;
    const turnDeg = (Math.acos(dot) * 180) / Math.PI;
    const sumX = dx1 + dx2;
    const sumY = dy1 + dy2;
    const headingRad = Math.hypot(sumX, sumY) > 1e-3 ? Math.atan2(sumX, sumY) : len2 > 1e-3 ? Math.atan2(dx2, dy2) : null;
    const dtS = Math.max(1, (rawCh[nextI]!.timestampMs - rawCh[prevI]!.timestampMs) / 1000);
    const speedMps = (len1 + len2) / dtS;
    deviating.push({
      idx,
      anchor: p,
      devDistM,
      turnDeg,
      queryCoord: nudgeViaToForwardCarriageway(p, headingRad, turnDeg, len1, len2, speedMps),
    });
  }
  if (deviating.length === 0) {
    return [];
  }
  const runs: ViaCand[][] = [[deviating[0]!]];
  for (let i = 1; i < deviating.length; i += 1) {
    const prev = deviating[i - 1]!;
    const cur = deviating[i]!;
    if (ptDist(prev.anchor, cur.anchor) > 2500 || cur.idx - prev.idx >= 4) {
      runs.push([cur]);
    } else {
      runs[runs.length - 1]!.push(cur);
    }
  }
  const buckets: ViaCand[][] = [];
  for (const run of runs) {
    const cumRun = [0];
    for (let i = 1; i < run.length; i += 1) {
      cumRun.push(cumRun[i - 1]! + ptDist(run[i - 1]!.anchor, run[i]!.anchor));
    }
    const totalRun = cumRun[cumRun.length - 1]!;
    if (totalRun <= 3800) {
      buckets.push(run);
      continue;
    }
    const numBuckets = Math.max(2, Math.round(totalRun / 3200));
    const split: ViaCand[][] = Array.from({ length: numBuckets }, () => []);
    for (let i = 0; i < run.length; i += 1) {
      const bin = Math.min(numBuckets - 1, Math.floor((cumRun[i]! / totalRun) * numBuckets));
      split[bin]!.push(run[i]!);
    }
    for (const bucket of split) {
      if (bucket.length > 0) {
        buckets.push(bucket);
      }
    }
  }
  const chosen: MacroViaSpec[] = [];
  for (const bucket of buckets) {
    if (bucket.length === 1) {
      const only = bucket[0]!;
      if (only.turnDeg <= 145) {
        chosen.push({ anchor: only.anchor, queryCoord: only.queryCoord });
      }
      continue;
    }
    const nonSpike = bucket.filter((c) => c.turnDeg <= 135);
    const pool = nonSpike.length > 0 ? nonSpike : bucket;
    const hasStraight = pool.some((c) => c.turnDeg <= 22);
    const cost = (c: ViaCand) =>
      c.turnDeg * 6 + (c.anchor.gpsAccuracy ?? 20) * 1.2 - Math.min(c.devDistM, 1200) * 0.15 + (hasStraight && c.turnDeg > 22 ? 180 : 0);
    let primary = pool[0]!;
    let bestCost = cost(primary);
    for (let i = 1; i < pool.length; i += 1) {
      const curCost = cost(pool[i]!);
      if (curCost < bestCost) {
        bestCost = curCost;
        primary = pool[i]!;
      }
    }
    let alt: ViaCand | undefined;
    let altCost = Infinity;
    for (const c of pool) {
      if (c.turnDeg <= 22 && ptDist(c.anchor, primary.anchor) >= 600) {
        const curCost = cost(c);
        if (curCost < altCost) {
          altCost = curCost;
          alt = c;
        }
      }
    }
    chosen.push({
      anchor: primary.anchor,
      queryCoord: primary.queryCoord,
      ...(alt ? { alt: { anchor: alt.anchor, queryCoord: alt.queryCoord } } : {}),
    });
  }
  const spaced: MacroViaSpec[] = [];
  for (const spec of chosen) {
    if (spaced.every((prev) => ptDist(prev.anchor, spec.anchor) >= 1100)) {
      spaced.push(spec);
    }
  }
  return capArr(spaced, 6);
}

function projectAnchorsMonotonic(
  rawCh: HistoryTrackPoint[],
  sp: SampledPoly,
): { ax: number[]; ay: number[]; projS: number[]; projIdx: number[] } {
  const { samples, lng0, lat0, mLng } = sp;
  const ax: number[] = [];
  const ay: number[] = [];
  const projS: number[] = [];
  const projIdx: number[] = [];
  let cur = 0;
  for (const p of rawCh) {
    const x = (p.gcjLng - lng0) * mLng;
    const y = (p.gcjLat - lat0) * M_LAT;
    ax.push(x);
    ay.push(y);
    let bestI = cur;
    let bestD = Infinity;
    for (let i = cur; i < samples.length; i += 1) {
      const d = Math.hypot(samples[i]!.x - x, samples[i]!.y - y);
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    cur = bestI;
    projIdx.push(bestI);
    projS.push(samples[bestI]!.s);
  }
  return { ax, ay, projS, projIdx };
}

function buildCumulativeTurn(samples: PolySample[], minChordM: number, reverse = false): number[] {
  const n = samples.length;
  const out = new Array<number>(n).fill(0);
  if (n < 2) {
    return out;
  }
  let anchorIdx = reverse ? n - 1 : 0;
  let hasLast = false;
  let lx = 0;
  let ly = 0;
  let acc = 0;
  const step = reverse ? -1 : 1;
  for (let i = anchorIdx + step; i >= 0 && i < n; i += step) {
    const dx = samples[i]!.x - samples[anchorIdx]!.x;
    const dy = samples[i]!.y - samples[anchorIdx]!.y;
    const dist = Math.hypot(dx, dy);
    if (dist >= minChordM) {
      const ux = dx / dist;
      const uy = dy / dist;
      if (hasLast) {
        acc += Math.acos(clamp(lx * ux + ly * uy, -1, 1));
      }
      lx = ux;
      ly = uy;
      hasLast = true;
      anchorIdx = i;
    }
    out[i] = acc;
  }
  return out;
}

function trimTerminalViaductCoils(coords: Coord[], rawCh: HistoryTrackPoint[]): Coord[] {
  let out = coords;
  const minTurnRad = (300 * Math.PI) / 180;
  const sp0 = samplePolyline(out);
  if (!sp0 || sp0.totalLen < 450 || rawCh.length < 2) {
    return coords;
  }
  const startProj = projectAnchorsMonotonic(rawCh, sp0).projS;
  const origin = rawCh[0]!;
  const startRef = rawCh.find((anchor) => ptDist(origin, anchor) >= 220);
  if (startRef) {
    const mLng = planeScale(origin.gcjLat);
    const rx = (startRef.gcjLng - origin.gcjLng) * mLng;
    const ry = (startRef.gcjLat - origin.gcjLat) * M_LAT;
    const rLen = Math.hypot(rx, ry);
    if (rLen > 1e-3) {
      const ux = rx / rLen;
      const uy = ry / rLen;
      const prefixTurn = buildCumulativeTurn(sp0.samples, 25);
      const sLimit = Math.min(1800, sp0.totalLen - 180, rawCh.length >= 3 ? Math.max(0, startProj[1]! - 80) : sp0.totalLen * 0.6);
      let backM = 0;
      let startCut: number | null = null;
      for (let w = 1; w < sp0.samples.length; w += 1) {
        const prev = sp0.samples[w - 1]!;
        if (prev.tx * ux + prev.ty * uy < -0.25) {
          backM += sp0.samples[w]!.s - prev.s;
        }
        const cur = sp0.samples[w]!;
        if (cur.s > sLimit) {
          break;
        }
        if (
          cur.s >= 260 &&
          prefixTurn[w]! >= minTurnRad &&
          cur.s / Math.max(1, pDist(out[0]!, [cur.lng, cur.lat])) >= 2.35 &&
          backM >= 120 &&
          pDist(ll(origin), [cur.lng, cur.lat]) <= 360 &&
          cur.tx * ux + cur.ty * uy >= 0.45
        ) {
          startCut = cur.s;
        }
      }
      if (startCut !== null) {
        const trimmed = suffixFromArc(out, sp0.cum, startCut);
        if (trimmed.length >= 2) {
          out = trimmed;
        }
      }
    }
  }
  const sp1 = out === coords ? sp0 : samplePolyline(out);
  if (!sp1 || sp1.totalLen < 450) {
    return out;
  }
  const endProj = out === coords ? startProj : projectAnchorsMonotonic(rawCh, sp1).projS;
  const dest = rawCh[rawCh.length - 1]!;
  let endRef: HistoryTrackPoint | undefined;
  for (let i = rawCh.length - 1; i >= 0; i -= 1) {
    if (ptDist(rawCh[i]!, dest) >= 220) {
      endRef = rawCh[i];
      break;
    }
  }
  if (endRef) {
    const mLng = planeScale(dest.gcjLat);
    const rx = (dest.gcjLng - endRef.gcjLng) * mLng;
    const ry = (dest.gcjLat - endRef.gcjLat) * M_LAT;
    const rLen = Math.hypot(rx, ry);
    if (rLen > 1e-3) {
      const ux = rx / rLen;
      const uy = ry / rLen;
      const suffixTurn = buildCumulativeTurn(sp1.samples, 25, true);
      const sMin = Math.max(
        180,
        sp1.totalLen - 1800,
        rawCh.length >= 3 ? endProj[rawCh.length - 2]! + 80 : sp1.totalLen * 0.4,
      );
      let backM = 0;
      let endCut: number | null = null;
      for (let w = sp1.samples.length - 2; w >= 0; w -= 1) {
        const cur = sp1.samples[w]!;
        if (cur.tx * ux + cur.ty * uy < -0.25) {
          backM += sp1.samples[w + 1]!.s - cur.s;
        }
        if (cur.s < sMin) {
          break;
        }
        const tailLen = sp1.totalLen - cur.s;
        if (
          tailLen >= 260 &&
          suffixTurn[w]! >= minTurnRad &&
          tailLen / Math.max(1, pDist(out[out.length - 1]!, [cur.lng, cur.lat])) >= 2.35 &&
          backM >= 120 &&
          pDist(ll(dest), [cur.lng, cur.lat]) <= 360 &&
          cur.tx * ux + cur.ty * uy >= 0.45
        ) {
          endCut = cur.s;
        }
      }
      if (endCut !== null) {
        const trimmed = prefixToArc(out, sp1.cum, endCut);
        if (trimmed.length >= 2) {
          out = trimmed;
        }
      }
    }
  }
  return out;
}

function buildBackwardPrefix(
  rawCh: HistoryTrackPoint[],
  sp: SampledPoly,
  ax: number[],
  ay: number[],
  projIdx: number[],
): number[] {
  const { samples } = sp;
  const n = samples.length;
  const prefixBack = new Array<number>(n).fill(0);
  const m = rawCh.length;
  if (m < 2) {
    return prefixBack;
  }
  const flowX = new Array<number>(n).fill(0);
  const flowY = new Array<number>(n).fill(0);
  const flowSpan = new Array<number>(n).fill(Infinity);
  const seedEdge = (k0: number, k1: number, i0: number, i1: number) => {
    const spanX = ax[k1]! - ax[k0]!;
    const spanY = ay[k1]! - ay[k0]!;
    const spanLen = Math.hypot(spanX, spanY);
    if (spanLen < 250) {
      return;
    }
    const ux = spanX / spanLen;
    const uy = spanY / spanLen;
    for (let i = i0; i <= i1; i += 1) {
      if (spanLen < flowSpan[i]!) {
        flowSpan[i] = spanLen;
        flowX[i] = ux;
        flowY[i] = uy;
      }
    }
  };
  seedEdge(0, 1, 0, projIdx[1]!);
  seedEdge(m - 2, m - 1, projIdx[m - 2]!, n - 1);
  for (let k = 1; k < m - 1; k += 1) {
    let kPrev = k - 1;
    let kNext = k + 1;
    while (
      Math.hypot(ax[kNext]! - ax[kPrev]!, ay[kNext]! - ay[kPrev]!) < 350 &&
      (kPrev > 0 || kNext < m - 1)
    ) {
      if (kPrev > 0) {
        kPrev -= 1;
      }
      if (Math.hypot(ax[kNext]! - ax[kPrev]!, ay[kNext]! - ay[kPrev]!) < 350 && kNext < m - 1) {
        kNext += 1;
      }
    }
    const spanX = ax[kNext]! - ax[kPrev]!;
    const spanY = ay[kNext]! - ay[kPrev]!;
    const spanLen = Math.hypot(spanX, spanY);
    if (spanLen < 350) {
      continue;
    }
    const dx1 = ax[k]! - ax[kPrev]!;
    const dy1 = ay[k]! - ay[kPrev]!;
    const dx2 = ax[kNext]! - ax[k]!;
    const dy2 = ay[kNext]! - ay[k]!;
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 > 1e-3 && l2 > 1e-3) {
      const turnDeg = (Math.acos(clamp((dx1 * dx2 + dy1 * dy2) / (l1 * l2), -1, 1)) * 180) / Math.PI;
      if (turnDeg > 85) {
        continue;
      }
    }
    const ux = spanX / spanLen;
    const uy = spanY / spanLen;
    const i0 = projIdx[kPrev]!;
    const i1 = projIdx[kNext]!;
    for (let i = i0; i <= i1; i += 1) {
      if (spanLen < flowSpan[i]!) {
        flowSpan[i] = spanLen;
        flowX[i] = ux;
        flowY[i] = uy;
      }
    }
  }
  for (let w = 0; w < n - 1; w += 1) {
    const isBack = Number.isFinite(flowSpan[w]!) && samples[w]!.tx * flowX[w]! + samples[w]!.ty * flowY[w]! < -0.45;
    prefixBack[w + 1] = prefixBack[w]! + (isBack ? samples[w + 1]!.s - samples[w]!.s : 0);
  }
  return prefixBack;
}

function findSupportingApexS(
  u: number,
  v: number,
  samples: PolySample[],
  ax: number[],
  ay: number[],
  projS: number[],
): number | null {
  const m = ax.length;
  if (m < 3) {
    return null;
  }
  const sA = samples[u]!.s;
  const sB = samples[v]!.s;
  const mx = 0.5 * (samples[u]!.x + samples[v]!.x);
  const my = 0.5 * (samples[u]!.y + samples[v]!.y);
  let r = 0;
  for (let w = u + 1; w < v; w += 1) {
    r = Math.max(r, Math.hypot(samples[w]!.x - mx, samples[w]!.y - my));
  }
  if (r < 55) {
    return null;
  }
  const minApexDist = Math.max(125, 0.45 * r);
  for (let k2 = 1; k2 < m - 1; k2 += 1) {
    const x2 = ax[k2]!;
    const y2 = ay[k2]!;
    if (Math.hypot(x2 - mx, y2 - my) < minApexDist) {
      continue;
    }
    let minD = Infinity;
    for (let w = u; w < v; w += 1) {
      minD = Math.min(minD, segDist(x2, y2, samples[w]!.x, samples[w]!.y, samples[w + 1]!.x, samples[w + 1]!.y));
      if (minD <= 135) {
        break;
      }
    }
    if (minD > 135) {
      continue;
    }
    for (let k1 = 0; k1 < k2; k1 += 1) {
      if (projS[k1]! > sA + 180) {
        continue;
      }
      const dx1 = x2 - ax[k1]!;
      const dy1 = y2 - ay[k1]!;
      const l1 = Math.hypot(dx1, dy1);
      if (l1 < 110) {
        continue;
      }
      for (let k3 = k2 + 1; k3 < m; k3 += 1) {
        if (projS[k3]! < sB - 180) {
          continue;
        }
        const dx2 = ax[k3]! - x2;
        const dy2 = ay[k3]! - y2;
        const l2 = Math.hypot(dx2, dy2);
        if (l2 < 110) {
          continue;
        }
        const d3M = Math.hypot(ax[k3]! - mx, ay[k3]! - my);
        const dot = (dx1 * dx2 + dy1 * dy2) / (l1 * l2);
        if (d3M <= 190 || dot < 0.25) {
          return projS[k2]!;
        }
      }
    }
  }
  return null;
}

/** Finds merged arc envelopes of loops that are not supported by chronological anchors. */
export function findUnsupportedLoopEnvelopes(
  coords: Coord[],
  rawCh: HistoryTrackPoint[],
  allowWiderNeck: boolean,
): LoopEnvelope[] {
  const sp = samplePolyline(coords);
  if (!sp || sp.totalLen < 120) {
    return [];
  }
  const { samples, cum, totalLen } = sp;
  const n = samples.length;
  const { ax, ay, projS, projIdx } = projectAnchorsMonotonic(rawCh, sp);
  const prefixBack = allowWiderNeck ? buildBackwardPrefix(rawCh, sp, ax, ay, projIdx) : [];
  const prefixTurn = allowWiderNeck ? buildCumulativeTurn(samples, 20) : [];
  const candidates: RawLoopInterval[] = [];
  const exemptCloverleafs: LoopEnvelope[] = [];

  // Build a 160 m spatial grid for segment crossings and near-pair checks.
  const cellM = 160;
  const grid = new Map<string, number[]>();
  const cellKey = (cx: number, cy: number) => `${cx},${cy}`;
  for (let i = 0; i < n; i += 1) {
    const k = cellKey(Math.floor(samples[i]!.x / cellM), Math.floor(samples[i]!.y / cellM));
    const list = grid.get(k);
    if (list) {
      list.push(i);
    } else {
      grid.set(k, [i]);
    }
  }

  const isCloverleafRamp = (uIdx: number, vIdx: number, cx: number, cy: number): boolean => {
    const sU = samples[uIdx]!.s;
    const sV = samples[vIdx]!.s;
    if (sV - sU > 700) {
      return false;
    }
    const pPre0 = pointAtArc(coords, cum, Math.max(0, sU - 160));
    const pPre1 = pointAtArc(coords, cum, sU);
    const pPost0 = pointAtArc(coords, cum, sV);
    const pPost1 = pointAtArc(coords, cum, Math.min(totalLen, sV + 160));
    const preDx = (pPre1[0] - pPre0[0]) * sp.mLng;
    const preDy = (pPre1[1] - pPre0[1]) * M_LAT;
    const postDx = (pPost1[0] - pPost0[0]) * sp.mLng;
    const postDy = (pPost1[1] - pPost0[1]) * M_LAT;
    const preLen = Math.hypot(preDx, preDy);
    const postLen = Math.hypot(postDx, postDy);
    if (preLen < 10 || postLen < 10 || Math.abs((preDx * postDx + preDy * postDy) / (preLen * postLen)) > 0.55) {
      return false;
    }
    let maxExc = 0;
    for (let w = uIdx + 1; w < vIdx; w += 1) {
      maxExc = Math.max(maxExc, Math.hypot(samples[w]!.x - cx, samples[w]!.y - cy));
    }
    return maxExc <= 185;
  };

  const cellRadius = allowWiderNeck ? 2 : 1;
  const minPretzelTurnRad = (310 * Math.PI) / 180;
  for (let u = 0; u < n; u += 1) {
    const su = samples[u]!;
    const cx = Math.floor(su.x / cellM);
    const cy = Math.floor(su.y / cellM);
    const nearby: number[] = [];
    for (let dx = -cellRadius; dx <= cellRadius; dx += 1) {
      for (let dy = -cellRadius; dy <= cellRadius; dy += 1) {
        const bucket = grid.get(cellKey(cx + dx, cy + dy));
        if (bucket) {
          for (const v of bucket) {
            if (v > u) {
              nearby.push(v);
            }
          }
        }
      }
    }
    nearby.sort((a, b) => a - b);
    let lastTightV = -1;
    let tightBest: RawLoopInterval | null = null;
    let lastWideV = -1;
    let wideBest: RawLoopInterval | null = null;
    const flushTight = () => {
      if (tightBest) {
        candidates.push(tightBest);
        tightBest = null;
      }
    };
    const flushWide = () => {
      if (wideBest) {
        candidates.push(wideBest);
        wideBest = null;
      }
    };

    for (const v of nearby) {
      const sv = samples[v]!;
      const ds = sv.s - su.s;
      if (ds > 12_000) {
        break;
      }
      // 1. Check 2D intersection between non-adjacent segments (u, u+1) and (v, v+1).
      if (u + 1 < n && v + 1 < n && v >= u + 2 && samples[v + 1]!.s - su.s >= 120) {
        const hit = segIntersect2D(
          su.x,
          su.y,
          samples[u + 1]!.x,
          samples[u + 1]!.y,
          sv.x,
          sv.y,
          samples[v + 1]!.x,
          samples[v + 1]!.y,
        );
        if (hit) {
          if (isCloverleafRamp(u, v + 1, hit.x, hit.y)) {
            exemptCloverleafs.push({ sA: su.s, sB: samples[v + 1]!.s });
          } else {
            candidates.push({ u, v: v + 1 });
          }
        }
      }
      if (ds < 160) {
        continue;
      }
      const chord = Math.hypot(sv.x - su.x, sv.y - su.y);
      // 2. Keep near-closed and antiparallel thresholds below the 85 m legal U-turn bridge.
      const isNearClosed = ds >= 200 && chord <= 72 && ds >= Math.max(chord * 4.2, chord + 165);
      const isAntiparallel = chord <= 68 && su.tx * sv.tx + su.ty * sv.ty < -0.62;
      if (
        (isNearClosed || isAntiparallel) &&
        !isCloverleafRamp(u, v, 0.5 * (su.x + sv.x), 0.5 * (su.y + sv.y))
      ) {
        if (lastTightV >= 0 && v - lastTightV > 3) {
          flushTight();
        }
        tightBest = { u, v, tight: true };
        lastTightV = v;
      }
      // 3. Detect wider block loops and S-pretzel coils that reverse against anchor flow.
      const isWide =
        allowWiderNeck &&
        chord <= 160 &&
        ds >= Math.max(320, chord * 4.5) &&
        prefixBack[v]! - prefixBack[u]! >= 180;
      const isPretzel =
        allowWiderNeck &&
        chord <= 260 &&
        ds >= Math.max(360, chord * 3.0) &&
        ds <= 3000 &&
        prefixTurn[v]! - prefixTurn[u]! >= minPretzelTurnRad &&
        prefixBack[v]! - prefixBack[u]! >= 140;
      if (isWide || isPretzel) {
        if (lastWideV >= 0 && v - lastWideV > 3) {
          flushWide();
        }
        wideBest = { u, v, wide: true };
        lastWideV = v;
      }
    }
    flushTight();
    flushWide();
  }

  const rawUnsupported: LoopEnvelope[] = [];
  const supportedTips: Array<{ sA: number; sB: number; apexS: number }> = [];
  for (const cand of candidates) {
    const sA = samples[cand.u]!.s;
    const sB = samples[cand.v]!.s;
    // Skip near-closed, antiparallel, and wide pairs around an exempt cloverleaf crossing.
    if (
      (cand.tight || cand.wide) &&
      exemptCloverleafs.some((cl) =>
        cand.tight
          ? sB - sA <= 700 && cl.sA - 120 <= sA && sA <= cl.sA + 80 && cl.sB - 80 <= sB && sB <= cl.sB + 120
          : sB - sA <= cl.sB - cl.sA + 380 &&
            cl.sA - 200 <= sA &&
            sA <= cl.sA + 80 &&
            cl.sB - 80 <= sB &&
            sB <= cl.sB + 200,
      )
    ) {
      continue;
    }
    const apexS = findSupportingApexS(cand.u, cand.v, samples, ax, ay, projS);
    if (apexS !== null) {
      supportedTips.push({ sA, sB, apexS });
    } else {
      rawUnsupported.push({ sA, sB });
    }
  }
  // Drop nested antiparallel tip slices around an anchor-supported loop apex.
  const unsupported = rawUnsupported.filter(
    (env) => !supportedTips.some((sup) => sup.sA <= env.sA + 20 && env.sB <= sup.sB + 20 && env.sA <= sup.apexS && sup.apexS <= env.sB),
  );
  if (unsupported.length === 0) {
    return [];
  }
  unsupported.sort((a, b) => a.sA - b.sA || b.sB - a.sB);
  const merged: LoopEnvelope[] = [unsupported[0]!];
  for (let i = 1; i < unsupported.length; i += 1) {
    const cur = merged[merged.length - 1]!;
    const next = unsupported[i]!;
    if (next.sA <= cur.sB + 80) {
      cur.sB = Math.max(cur.sB, next.sB);
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/** Returns the total arc length in meters across unsupported loop envelopes. */
export function measureUnsupportedLoopMeters(
  coords: Coord[],
  rawCh: HistoryTrackPoint[],
  allowWiderNeck: boolean,
): number {
  return findUnsupportedLoopEnvelopes(coords, rawCh, allowWiderNeck).reduce((sum, env) => sum + (env.sB - env.sA), 0);
}

function isPointNearEnvelopes(
  ptCoord: Coord,
  coords: Coord[],
  cum: number[],
  envs: LoopEnvelope[],
  thresholdM: number,
): boolean {
  const mLng = planeScale(ptCoord[1]);
  for (const env of envs) {
    const segCoords = slicePolylineByArc(coords, cum, env.sA, env.sB);
    if (segCoords.length < 2) {
      continue;
    }
    const xy: Coord[] = segCoords.map(([lng, lat]) => [(lng - ptCoord[0]) * mLng, (lat - ptCoord[1]) * M_LAT]);
    if (minDistToPoly(0, 0, xy) <= thresholdM) {
      return true;
    }
  }
  return false;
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
  allowWiderNeck = rawCh.length >= 2,
): Coord[] {
  const valid = candidates
    .map((cand, rank) => ({ cand, rank }))
    .filter(({ cand }) => passesFidelityGate(rawCh, cand.coords, maxCrossM));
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

  for (const { cand, rank } of valid) {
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
    const turnPenalty = 10 * countSharpTurnsPerKm(cand.coords);
    const adjBonus = prevEndHeadingRad !== null && startAz !== null ? -16 * Math.cos(startAz - prevEndHeadingRad) : 0;
    const timePenalty = cand.durationS > 0 && obsDurationS > 0 ? 35 * Math.abs(Math.log(cand.durationS / obsDurationS)) : 0;
    const historySupportRatio = historicalSamples.length > 0
      ? computeCorridorSupport(cand.coords, historicalSamples, startMs, endMs)
      : 0;
    const historyBonus = -45 * historySupportRatio;
    const rankPenalty = rank * 16;
    const loopMeters = maxCrossM > 120 ? measureUnsupportedLoopMeters(cand.coords, rawCh, allowWiderNeck) : 0;
    const loopPenalty = loopMeters >= 160 ? 320 + loopMeters * 2.2 : 0;
    const score = rms + prismPenalty + headingPenalty + turnPenalty + adjBonus + timePenalty + historyBonus + rankPenalty + loopPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestCoords = cand.coords;
    }
  }
  return bestCoords;
}

function fetchSingleWalking(
  amap: AMapNamespace,
  a: Coord,
  b: Coord,
  req: ReqFn,
  proxyCtx: ProxyFetchCtx | null,
  prefix = "walk-term",
): Promise<Coord[]> {
  const a6 = coord6(a);
  const b6 = coord6(b);
  return req(cacheKeyCoords(prefix, [a, b]), "AMap.Walking", (done) =>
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
}

async function runWalk(
  amap: AMapNamespace,
  anchors: HistoryTrackPoint[],
  req: ReqFn,
  proxyCtx: ProxyFetchCtx | null,
): Promise<Coord[]> {
  const out: Coord[] = [];
  for (let i = 0; i < anchors.length - 1; i += 1) {
    const c = await fetchSingleWalking(amap, ll(anchors[i]!), ll(anchors[i + 1]!), req, proxyCtx, "walking");
    if (c.length < 2) {
      return [];
    }
    out.push(...(out.length ? c.slice(1) : c));
  }
  return out;
}

function subdivideLinearCoords(a: Coord, b: Coord, maxStepM = 25): Coord[] {
  const steps = Math.max(1, Math.ceil(pDist(a, b) / maxStepM));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const f = i / steps;
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  });
}

function bestTrimArc(coords: Coord[], cum: number[], lo: number, hi: number, target: Coord): { s: number; d: number } {
  let sBest = lo;
  let dBest = Infinity;
  for (let s = lo; s <= hi; s += 8) {
    const d = pDist(pointAtArc(coords, cum, s), target);
    if (d < dBest) {
      dBest = d;
      sBest = s;
    }
  }
  return { s: sBest, d: dBest };
}

function findBacktrackJoin(
  coords: Coord[],
  cum: number[],
  sStart: number,
  sEnd: number,
  walk: Coord[],
  jFrom: number,
  jTo: number,
  preferLast: boolean,
): { sJoin: number; jMatch: number } | null {
  if (sEnd < sStart) {
    return null;
  }
  const step = preferLast ? -8 : 8;
  for (let s = preferLast ? sEnd : sStart; preferLast ? s >= sStart : s <= sEnd; s += step) {
    const sp = pointAtArc(coords, cum, s);
    let bestJ = -1;
    let bestD = 16;
    for (let j = jFrom; j < jTo; j += 1) {
      const d = pDist(walk[j]!, sp);
      if (d <= bestD) {
        bestD = d;
        bestJ = j;
      }
    }
    if (bestJ >= 0) {
      return { sJoin: s, jMatch: bestJ };
    }
  }
  return null;
}

async function connectTerminalEndpoints(
  amap: AMapNamespace,
  req: ReqFn,
  rawCh: HistoryTrackPoint[],
  initialCoords: Coord[],
  proxyCtx: ProxyFetchCtx | null,
  useWalkingApi: boolean,
): Promise<{ coords: Coord[]; walkSegs: Coord[][] }> {
  let c = initialCoords;
  const walkSegs: Coord[][] = [];
  if (c.length < 2 || rawCh.length < 2) {
    return { coords: c, walkSegs };
  }
  const connectEnd = async (isDest: boolean) => {
    const target = ll(isDest ? rawCh[rawCh.length - 1]! : rawCh[0]!);
    const tip = () => (isDest ? c[c.length - 1]! : c[0]!);
    let gap = pDist(tip(), target);
    if (gap <= 12 || gap > 650) {
      return;
    }
    const trim = (maxWin: number, minSave: number) => {
      const cum = computeCumArc(c);
      const total = cum[cum.length - 1]!;
      const win = Math.min(maxWin, total * (maxWin > 200 ? 0.35 : 0.25));
      if (total <= (maxWin > 200 ? 40 : 20)) {
        return;
      }
      const lo = isDest ? Math.max(20, total - win) : 0;
      const hi = isDest ? total : Math.min(total - 20, win);
      const best = bestTrimArc(c, cum, lo, hi, target);
      if (best.d + minSave < gap) {
        c = isDest ? prefixToArc(c, cum, best.s) : suffixFromArc(c, cum, best.s);
        gap = best.d;
      }
    };
    trim(380, 18);
    if (useWalkingApi && gap > 22 && gap <= 550) {
      const w = await fetchSingleWalking(amap, isDest ? tip() : target, isDest ? target : tip(), req, proxyCtx);
      if (w.length >= 2 && pathDist(w) <= Math.max(gap * 2.4, gap + 100)) {
        const cum2 = computeCumArc(c);
        const total2 = cum2[cum2.length - 1]!;
        const join = isDest
          ? findBacktrackJoin(c, cum2, Math.max(20, total2 - 350), Math.max(20, total2 - 15), w, 1, w.length, false)
          : findBacktrackJoin(c, cum2, 15, Math.min(total2 - 20, 350), w, 0, w.length - 1, true);
        const cand = dedupeCoords(
          isDest
            ? join
              ? [...prefixToArc(c, cum2, join.sJoin), ...w.slice(join.jMatch)]
              : [...c, ...w]
            : join
              ? [...w.slice(0, join.jMatch + 1), ...suffixFromArc(c, cum2, join.sJoin)]
              : [...w, ...c],
        );
        if (measureUnsupportedLoopMeters(cand, rawCh, false) <= measureUnsupportedLoopMeters(c, rawCh, false) + 45) {
          c = cand;
          walkSegs.push(w);
        }
      }
    }
    gap = pDist(tip(), target);
    if (gap > 3 && gap <= 320) {
      trim(160, 12);
      c = dedupeCoords(
        isDest
          ? [...c, ...subdivideLinearCoords(tip(), target, 25).slice(1)]
          : [...subdivideLinearCoords(target, tip(), 25).slice(0, -1), ...c],
      );
    }
  };
  await connectEnd(true);
  await connectEnd(false);
  return { coords: c, walkSegs };
}

function capTerminalConfidence(
  pts: HistoryTrackPoint[],
  baseCoords: Coord[],
  walkSegs: Coord[][] = [],
  walkCap = 0.70,
  pinCap = 0.64,
): HistoryTrackPoint[] {
  if (pts.length === 0 || baseCoords.length < 2) {
    return pts;
  }
  const lng0 = baseCoords[0]![0];
  const lat0 = baseCoords[0]![1];
  const mLng = planeScale(lat0);
  const toXY = ([lng, lat]: Coord): Coord => [(lng - lng0) * mLng, (lat - lat0) * M_LAT];
  const baseXY = baseCoords.map(toXY);
  const walkXYs = walkSegs.filter((s) => s.length >= 2).map((s) => s.map(toXY));
  return pts.map((pt) => {
    const [px, py] = toXY(ll(pt));
    if (minDistToPoly(px, py, baseXY) <= 18) {
      return pt;
    }
    const cap = walkXYs.some((xy) => minDistToPoly(px, py, xy) <= 18) ? walkCap : pinCap;
    return stampConfidence(pt, Math.min(pt.confidenceScore ?? 0.68, cap));
  });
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
                strategy: policy === (amap.DrivingPolicy?.MULTI_POLICIES ?? 5) ? "10" : String(policy),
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
  motorCoords: Coord[] = c,
  walkSegs: Coord[][] = [],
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
  return {
    pts: motorCoords === c && walkSegs.length === 0 ? pts : capTerminalConfidence(pts, motorCoords, walkSegs),
    historyAssisted,
  };
}

async function healSyntheticLoops(
  amap: AMapNamespace,
  req: ReqFn,
  rawCh: HistoryTrackPoint[],
  initialCoords: Coord[],
  allowWiderNeck: boolean,
  historicalSamples: CorridorSample[],
  proxyCtx: ProxyFetchCtx | null,
): Promise<Coord[]> {
  let coords = trimTerminalViaductCoils(dedupeCoords(initialCoords), rawCh);
  const leastDistPolicy = amap.DrivingPolicy?.LEAST_DISTANCE ?? 2;
  const multiPolicy = amap.DrivingPolicy?.MULTI_POLICIES ?? 5;
  const leastTimePolicy = amap.DrivingPolicy?.LEAST_TIME ?? 0;
  const attempted = new Set<string>();
  for (let pass = 0; pass < 5; pass += 1) {
    if (coords.length < 2) {
      break;
    }
    const envs = findUnsupportedLoopEnvelopes(coords, rawCh, allowWiderNeck);
    const curLoopMeters = envs.reduce((sum, env) => sum + (env.sB - env.sA), 0);
    if (curLoopMeters < 160) {
      break;
    }
    let env: LoopEnvelope | null = null;
    let bestSpan = -1;
    let envKey = "";
    for (const item of envs) {
      const key = `${Math.round(item.sA / 25)}:${Math.round(item.sB / 25)}`;
      const span = item.sB - item.sA;
      if (!attempted.has(key) && span > bestSpan) {
        env = item;
        bestSpan = span;
        envKey = key;
      }
    }
    if (!env) {
      break;
    }
    attempted.add(envKey);
    const envSpan = env.sB - env.sA;
    const maxRemainingLoopMeters = Math.max(0, curLoopMeters - envSpan * 0.65);
    const cum = computeCumArc(coords);
    const totalLen = cum[cum.length - 1]!;
    // 1. Trim a wrong-carriageway U-turn stem at the start without extra API calls.
    if (env.sA <= 260 && totalLen - env.sB >= 100 && pDist(ll(rawCh[0]!), pointAtArc(coords, cum, env.sB)) <= 125) {
      const trimmed = suffixFromArc(coords, cum, env.sB);
      if (trimmed.length >= 2) {
        coords = trimmed;
        attempted.clear();
        continue;
      }
    }
    // 2. Trim a wrong-carriageway U-turn tail at the end without extra API calls.
    if (
      totalLen - env.sB <= 260 &&
      env.sA >= 100 &&
      pDist(ll(rawCh[rawCh.length - 1]!), pointAtArc(coords, cum, env.sA)) <= 125
    ) {
      const trimmed = prefixToArc(coords, cum, env.sA);
      if (trimmed.length >= 2) {
        coords = trimmed;
        attempted.clear();
        continue;
      }
    }
    // 3. Bridge a mid-route loop with a zero-waypoint AMap.Driving road route.
    let healed = false;
    const policies: Array<{ policy: number; prefix: string; fallbackOnly?: boolean }> = [
      { policy: leastDistPolicy, prefix: "driving9-heal-ld" },
      { policy: multiPolicy, prefix: "driving9-heal" },
      { policy: leastTimePolicy, prefix: "driving9-heal-lt", fallbackOnly: true },
    ];
    for (const padM of [280, 680, 1350]) {
      const escapeStart = padM >= 1350 && env.sA <= padM;
      const escapeEnd = padM >= 1350 && totalLen - env.sB <= padM;
      const sPre = escapeStart ? 0 : env.sA > 90 ? Math.max(Math.min(75, env.sA * 0.5), env.sA - padM) : 0;
      const sPost = escapeEnd
        ? totalLen
        : totalLen - env.sB > 90
          ? Math.min(totalLen - Math.min(75, (totalLen - env.sB) * 0.5), env.sB + padM)
          : totalLen;
      const spanLen = sPost - sPre;
      if (spanLen < 160) {
        continue;
      }
      const pPre = escapeStart ? ll(rawCh[0]!) : pointAtArc(coords, cum, sPre);
      const pPost = escapeEnd ? ll(rawCh[rawCh.length - 1]!) : pointAtArc(coords, cum, sPost);
      const hPre = headingAtArc(coords, cum, sPre);
      const hPost = headingAtArc(coords, cum, sPost);
      const base = rawCh[0]!;
      const t0 = base.timestampMs;
      const t1 = t0 + Math.max(10_000, Math.round((pDist(pPre, pPost) / 10) * 1000));
      const bridgeAnchors = [
        mkTrackPt(t0, pPre[0], pPre[1], { ...base, ...(hPre !== null ? { headingRad: hPre } : {}) }),
        mkTrackPt(t1, pPost[0], pPost[1], { ...base, ...(hPost !== null ? { headingRad: hPost } : {}) }),
      ];
      let anyReturnedCoords = false;
      for (const attempt of policies) {
        if (attempt.fallbackOnly && anyReturnedCoords) {
          continue;
        }
        const bridge = await callDrivingCandidates(
          amap,
          req,
          cacheKeyCoords(attempt.prefix, [pPre, pPost]),
          bridgeAnchors,
          [],
          attempt.policy,
          historicalSamples,
          hPre,
          proxyCtx,
        );
        if (bridge.length < 2) {
          continue;
        }
        anyReturnedCoords = true;
        const bLen = pathDist(bridge);
        const startOk = sPre > 0 ? pDist(bridge[0]!, pPre) <= 55 : pDist(bridge[0]!, ll(rawCh[0]!)) <= 450;
        const endOk = sPost < totalLen
          ? pDist(bridge[bridge.length - 1]!, pPost) <= 55
          : pDist(bridge[bridge.length - 1]!, ll(rawCh[rawCh.length - 1]!)) <= 450;
        if (
          !startOk ||
          !endOk ||
          bLen >= spanLen - 120 ||
          bLen > spanLen * 0.86 ||
          measureUnsupportedLoopMeters(bridge, bridgeAnchors, false) >= 160
        ) {
          continue;
        }
        let spliced = dedupeCoords([
          ...(sPre > 0 ? prefixToArc(coords, cum, sPre) : []),
          ...bridge,
          ...(sPost < totalLen ? suffixFromArc(coords, cum, sPost) : []),
        ]);
        if (sPre === 0 || sPost === totalLen) {
          spliced = trimTerminalViaductCoils(spliced, rawCh);
        }
        if (spliced.length >= 2 && measureUnsupportedLoopMeters(spliced, rawCh, allowWiderNeck) <= maxRemainingLoopMeters) {
          coords = sPre === 0 || sPost === totalLen ? spliced : trimTerminalViaductCoils(spliced, rawCh);
          attempted.clear();
          healed = true;
          break;
        }
      }
      if (healed) {
        break;
      }
    }
    if (healed) {
      continue;
    }
    // 4. Snip only a same-level, same-direction pinch when no road bridge works.
    const pA = pointAtArc(coords, cum, env.sA);
    const pB = pointAtArc(coords, cum, env.sB);
    const hA = headingAtArc(coords, cum, env.sA);
    const hB = headingAtArc(coords, cum, env.sB);
    if (pDist(pA, pB) <= 15 && hA !== null && hB !== null && Math.cos(hA - hB) >= 0.82) {
      const snipped = dedupeCoords([...prefixToArc(coords, cum, env.sA), ...suffixFromArc(coords, cum, env.sB).slice(1)]);
      if (snipped.length >= 2 && measureUnsupportedLoopMeters(snipped, rawCh, allowWiderNeck) <= maxRemainingLoopMeters) {
        coords = snipped;
        attempted.clear();
      }
    }
  }
  return coords;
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
    const cDirectRaw = await callDrivingCandidates(amap, req, cacheKey("driving9", [o, d]), rawCh, [], multiPolicy, historicalSamples, chunkPrevHeading, proxyCtx);
    const cDirect = cDirectRaw.length >= 2 ? trimTerminalViaductCoils(cDirectRaw, rawCh) : cDirectRaw;
    const viaSpecs = selectMacroViaSpecs(rawCh, cDirect);
    const allowWider = viaSpecs.length > 0 || rawCh.length >= 2;
    let c = cDirect;
    let cVia: Coord[] = [];
    let healedVia = false;
    if (viaSpecs.length > 0) {
      const wps = viaSpecs.map((s) => s.queryCoord);
      cVia = await callDrivingCandidates(
        amap,
        req,
        cacheKeyCoords("driving9-via", [ll(o), ...wps, ll(d)]),
        rawCh,
        wps,
        multiPolicy,
        historicalSamples,
        chunkPrevHeading,
        proxyCtx,
      );
      if (cVia.length >= 2) {
        cVia = trimTerminalViaductCoils(cVia, rawCh);
        const viaLoopM = measureUnsupportedLoopMeters(cVia, rawCh, true);
        if (viaLoopM >= 160) {
          const envs = findUnsupportedLoopEnvelopes(cVia, rawCh, true);
          const viaCum = computeCumArc(cVia);
          let touched = false;
          const retryWps: Coord[] = [];
          for (const spec of viaSpecs) {
            if (
              isPointNearEnvelopes(ll(spec.anchor), cVia, viaCum, envs, 650) ||
              isPointNearEnvelopes(spec.queryCoord, cVia, viaCum, envs, 650)
            ) {
              touched = true;
              if (spec.alt) {
                retryWps.push(spec.alt.queryCoord);
              }
            } else {
              retryWps.push(spec.queryCoord);
            }
          }
          const differs =
            retryWps.length !== wps.length || retryWps.some((wp, idx) => pDist(wp, wps[idx]!) > 1);
          if (touched && retryWps.length > 0 && differs) {
            const cRetryRaw = await callDrivingCandidates(
              amap,
              req,
              cacheKeyCoords("driving9-via", [ll(o), ...retryWps, ll(d)]),
              rawCh,
              retryWps,
              multiPolicy,
              historicalSamples,
              chunkPrevHeading,
              proxyCtx,
            );
            const cRetry = cRetryRaw.length >= 2 ? trimTerminalViaductCoils(cRetryRaw, rawCh) : cRetryRaw;
            if (cRetry.length >= 2) {
              const retryLoopM = measureUnsupportedLoopMeters(cRetry, rawCh, true);
              if (
                retryLoopM + 1e-3 < viaLoopM ||
                (Math.abs(retryLoopM - viaLoopM) <= 1e-3 &&
                  computeCappedRmsMeters(rawCh, cRetry, 800) < computeCappedRmsMeters(rawCh, cVia, 800))
              ) {
                cVia = cRetry;
              }
            }
          }
          if (measureUnsupportedLoopMeters(cVia, rawCh, true) >= 160) {
            cVia = await healSyntheticLoops(amap, req, rawCh, cVia, true, historicalSamples, proxyCtx);
            healedVia = true;
          }
        }
      }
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
      if (viaSpecs.length === 0) {
        c = await callDrivingCandidates(amap, req, cacheKey("driving9-lt", [o, d]), rawCh, [], leastTimePolicy, historicalSamples, chunkPrevHeading, proxyCtx);
      } else {
        const stops = [o, ...viaSpecs.map((s) => s.anchor), d];
        const pairOut: HistoryTrackPoint[] = [];
        let stitchedCoords: Coord[] = [];
        let stitchedRaw: HistoryTrackPoint[] = [];
        const flushStitched = async () => {
          if (stitchedCoords.length < 2 || stitchedRaw.length < 2) {
            stitchedCoords = [];
            stitchedRaw = [];
            return;
          }
          stitchedCoords = trimTerminalViaductCoils(stitchedCoords, stitchedRaw);
          if (measureUnsupportedLoopMeters(stitchedCoords, stitchedRaw, true) >= 160) {
            stitchedCoords = await healSyntheticLoops(amap, req, stitchedRaw, stitchedCoords, true, historicalSamples, proxyCtx);
          }
          const motorCoords = stitchedCoords;
          const conn = await connectTerminalEndpoints(amap, req, stitchedRaw, stitchedCoords, proxyCtx, true);
          stitchedCoords = conn.coords;
          const seg = projectDriveSegment(stitchedRaw, stitchedCoords, historicalSamples, false, motorCoords, conn.walkSegs);
          historyAssisted ||= seg.historyAssisted;
          pairOut.push(...(pairOut.length ? seg.pts.slice(1) : seg.pts));
          stitchedCoords = [];
          stitchedRaw = [];
        };
        for (let k = 0; k < stops.length - 1; k += 1) {
          const sa = stops[k]!;
          const sb = stops[k + 1]!;
          const pi0 = Math.max(0, rawCh.indexOf(sa));
          const pi1 = rawCh.indexOf(sb, pi0);
          const pairRaw = pi1 > pi0 ? rawCh.slice(pi0, pi1 + 1) : [sa, sb];
          const pairCoords = await callDrivingCandidates(amap, req, cacheKey("driving9-pair", [sa, sb]), pairRaw, [], leastTimePolicy, historicalSamples, prevEndHeadingRad, proxyCtx);
          if (pairCoords.length >= 2 && passesFidelityGate(pairRaw, pairCoords, 220)) {
            matched = true;
            if (stitchedCoords.length === 0) {
              stitchedCoords = pairCoords.slice();
              stitchedRaw = pairRaw.slice();
            } else {
              stitchedCoords = dedupeCoords([...stitchedCoords, ...pairCoords]);
              stitchedRaw = [...stitchedRaw, ...pairRaw.slice(1)];
            }
            prevEndHeadingRad = routeEndHeadingRad(pairCoords);
          } else {
            await flushStitched();
            const pairPts = fitClothoidTrack(pairRaw);
            pairOut.push(...(pairOut.length ? pairPts.slice(1) : pairPts));
            prevEndHeadingRad = null;
          }
        }
        await flushStitched();
        out.push(...(out.length ? pairOut.slice(1) : pairOut));
        continue;
      }
    }
    if (!healedVia && c.length >= 2) {
      c = trimTerminalViaductCoils(c, rawCh);
      if (measureUnsupportedLoopMeters(c, rawCh, allowWider) >= 160) {
        c = await healSyntheticLoops(amap, req, rawCh, c, allowWider, historicalSamples, proxyCtx);
      }
    }
    const ok = passesFidelityGate(rawCh, c, 220);
    matched ||= ok;
    let pts: HistoryTrackPoint[];
    if (ok) {
      const motorCoords = c;
      const conn = await connectTerminalEndpoints(amap, req, rawCh, c, proxyCtx, true);
      c = conn.coords;
      const seg = projectDriveSegment(rawCh, c, historicalSamples, false, motorCoords, conn.walkSegs);
      historyAssisted ||= seg.historyAssisted;
      pts = seg.pts;
      prevEndHeadingRad = routeEndHeadingRad(motorCoords);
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
      const { coords: wcConn } = await connectTerminalEndpoints(amap, req, workAnchors, wc, proxyCtx, false);
      const rms = computeCappedRmsMeters(workAnchors, wcConn, 600);
      const pts = projectPts(workAnchors, wcConn, (l, r) => {
        const stepDt = Math.max(0, r.timestampMs - l.timestampMs);
        const stepM = ptDist(l, r);
        if (stepDt <= 480_000 && stepM <= 800) {
          return clamp(0.86 + (rms <= 15 ? 0.06 : rms <= 40 ? 0.02 : -0.04), 0.8, 0.92);
        }
        return clamp(0.62 + (rms <= 20 ? 0.04 : rms <= 60 ? 0.01 : -0.04), 0.3, 0.98);
      });
      return { points: capTerminalConfidence(pts, wc, [], 0.66, 0.66), historyAssisted: false };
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
    const conn = await connectTerminalEndpoints(amap, req, workAnchors, gc, proxyCtx, true);
    const rms = computeCappedRmsMeters(workAnchors, conn.coords, 600);
    const graspScore = clamp(0.94 + (rms <= 15 ? 0.04 : rms <= 40 ? 0.01 : rms <= 100 ? -0.02 : -0.04), 0.9, 0.98);
    return {
      points: capTerminalConfidence(projectPts(workAnchors, conn.coords, () => graspScore), gc, conn.walkSegs),
      historyAssisted: false,
    };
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

/** Returns true when a short leg in China cannot be matched on the road network. */
export function isUnobservableMicroLeg(anchors: HistoryTrackPoint[]): boolean {
  if (anchors.length < 2 || anchors.every((p) => outOfChina(p.gcjLng, p.gcjLat))) {
    return false;
  }
  const spanM = maxTrackSpreadMeters(anchors);
  const z0 = anchors[0]!.zoneId;
  return spanM < 130 || (spanM < 220 && z0 !== null && anchors.every((p) => p.zoneId === z0));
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
    const req: ReqFn = async (reqKey, plugin, exec) => {
      const hit = this._c.get(reqKey, this._n());
      if (hit) {
        return hit;
      }
      const c = await this._req(amap, plugin, epoch, exec);
      if (c.length >= 2) {
        this._c.set(reqKey, roundPts(c), this._n());
      }
      return c;
    };
    const out: HistoryTripLeg[] = [];
    let anySnapped = false;
    let omitted = false;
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
      } else if (
        this._diag === null
        && !this._b.getStatus().locked
        && isUnobservableMicroLeg(inputLeg.anchors ?? inputLeg.points)
      ) {
        omitted = true;
      } else {
        out.push(leg);
      }
    }
    if (anySnapped) {
      this._diag = null;
    }
    return omitted ? out.map((l, idx) => ({ ...l, index: idx })) : out;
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
