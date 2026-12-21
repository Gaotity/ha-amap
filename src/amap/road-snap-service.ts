import { DEFAULT_DAILY_ROAD_SNAP_CAP, MAX_DAILY_ROAD_SNAP_CAP } from "../config/schema";
import { computeCorridorSupport, inferHabitualWaypoints, type CorridorSample } from "../data/corridor-memory";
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

export const ROAD_SNAP_CACHE_STORAGE_KEY = "ha-amap-card:road-snap-cache:v1";
export const ROAD_SNAP_BUDGET_STORAGE_KEY = "ha-amap-card:road-snap-budget:v1";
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
const MAX_DRIVING_WAYPOINTS = 16;
const MAX_VIRTUAL_PER_STEP = 3;
const SPARSE_STEP_FOR_HABITUAL_M = 1500;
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
const pDist = (a: Coord, b: Coord) => haversineDistanceMeters(a[0], a[1], b[0], b[1]);
const pathDist = (c: Coord[]) => c.reduce((s, p, i) => (i ? s + pDist(c[i - 1]!, p) : 0), 0);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const roundPts = (c: Coord[]): Coord[] => c.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]);
const fmtCoord = (lng: number, lat: number) => `${lng.toFixed(4)},${lat.toFixed(4)}`;
const cacheKey = (m: string, a: HistoryTrackPoint[]) => `${m}:${a.map((p) => fmtCoord(p.gcjLng, p.gcjLat)).join(";")}`;
const driveCacheKey = (ch: HistoryTrackPoint[], virtualCoords: Coord[]) => {
  const base = cacheKey("driving6", ch);
  return virtualCoords.length > 0 ? `${base}|v:${virtualCoords.map(([x, y]) => fmtCoord(x, y)).join(";")}` : base;
};
const routeCb = (done: DoneFn) => (st: string, res: unknown) =>
  done(st === "complete" ? extractRoute(res) : [], st === "complete" ? null : toQuotaErrorPayload(st, res));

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

function extractStepPath(steps: Array<{ path?: unknown[] }> | undefined): Coord[] {
  const out: Coord[] = [];
  for (const s of steps ?? []) {
    for (const item of s.path ?? []) {
      const pt = toCoord(item);
      const prev = out[out.length - 1];
      if (pt && (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6)) {
        out.push(pt);
      }
    }
  }
  return out;
}

function extractCandidates(res: unknown): RouteCandidate[] {
  const routes = (res as { routes?: Array<{ distance?: unknown; time?: unknown; steps?: Array<{ path?: unknown[] }> }> } | null)?.routes ?? [];
  const out: RouteCandidate[] = [];
  for (const route of routes) {
    const coords = extractStepPath(route.steps);
    if (coords.length < 2) {
      continue;
    }
    const rawDist = Number(route.distance);
    const rawTime = Number(route.time);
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

function computeRmsMeters(anchors: HistoryTrackPoint[], coords: Coord[]): number {
  const lng0 = anchors[0]!.gcjLng;
  const lat0 = anchors[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const sXY: Coord[] = coords.map(([lng, lat]) => [(lng - lng0) * mLng, (lat - lat0) * M_LAT]);
  let sumSq = 0;
  for (const p of anchors) {
    const d = minDistToPoly((p.gcjLng - lng0) * mLng, (p.gcjLat - lat0) * M_LAT, sXY);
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
  const rms = computeRmsMeters(anchors, coords);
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

function stepMode(a: HistoryTrackPoint, b: HistoryTrackPoint): "walking" | "driving" | null {
  if (outOfChina(a.gcjLng, a.gcjLat) && outOfChina(b.gcjLng, b.gcjLat)) {
    return null;
  }
  const dt = b.timestampMs - a.timestampMs;
  if (dt < 1000) {
    return null;
  }
  const d = ptDist(a, b);
  if (d < 60 || d > 60_000) {
    return null;
  }
  const kmh = (d * 3.6) / (dt / 1000);
  if (kmh > 165) {
    return null;
  }
  if (d <= 1200 && kmh < 7.5 && dt <= 900_000) {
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

const samePt = (a: HistoryTrackPoint, b: HistoryTrackPoint) =>
  a === b || (a.timestampMs === b.timestampMs && Math.abs(a.gcjLng - b.gcjLng) < 1e-6 && Math.abs(a.gcjLat - b.gcjLat) < 1e-6);

function minDistToPoly(px: number, py: number, poly: Coord[]): number {
  let minD = Infinity;
  for (let i = 1; i < poly.length; i += 1) {
    minD = Math.min(minD, segDist(px, py, poly[i - 1]![0], poly[i - 1]![1], poly[i]![0], poly[i]![1]));
  }
  return minD;
}

/** Compares snapped route length and lateral distance with observed anchors. */
export function passesFidelityGate(anchors: HistoryTrackPoint[], snapped: Coord[], maxCrossM: number): boolean {
  if (anchors.length < 2 || snapped.length < 2) {
    return false;
  }
  const rawD = pathDist(anchors.map(ll));
  const ratio = rawD > 1 ? pathDist(snapped) / rawD : 0;
  let maxStep = 0;
  let maxDt = 0;
  for (let i = 1; i < anchors.length; i += 1) {
    maxStep = Math.max(maxStep, pDist(ll(anchors[i - 1]!), ll(anchors[i]!)));
    maxDt = Math.max(maxDt, Math.max(0, anchors[i]!.timestampMs - anchors[i - 1]!.timestampMs));
  }
  // Keep dense walking gates (<= 120 m) strict up to 480 s to match dense walking confidence.
  const sparse = maxStep > 1800 || maxDt > (maxCrossM <= 120 ? 480_000 : 240_000);
  if (sparse ? ratio < 0.72 || ratio > 3.2 : ratio < 0.8 || ratio > 1.38) {
    return false;
  }
  const lng0 = anchors[0]!.gcjLng;
  const lat0 = anchors[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const xy = (x: number, y: number): Coord => [(x - lng0) * mLng, (y - lat0) * M_LAT];
  const aXY = anchors.map((p) => xy(p.gcjLng, p.gcjLat));
  const sXY = snapped.map(([lng, lat]) => xy(lng, lat));
  const maxAnchorToSnap = sparse ? Math.max(maxCrossM, 260) : maxCrossM;
  const maxSnapToAnchor = sparse ? Math.max(2200, maxStep * 0.85) : maxCrossM;
  return (
    sXY.every(([px, py]) => minDistToPoly(px, py, aXY) <= maxSnapToAnchor) &&
    aXY.every(([px, py]) => minDistToPoly(px, py, sXY) <= maxAnchorToSnap)
  );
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
    if (obsDurationS > 0 && impliedRoadSpeed > MAX_PRISM_SPEED_MPS) {
      continue;
    }
    const rms = computeRmsMeters(rawCh, cand.coords);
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
    const score = rms + headingPenalty + turnPenalty + adjBonus + timePenalty + historyBonus;
    if (score < bestScore) {
      bestScore = score;
      bestCoords = cand.coords;
    }
  }
  return bestCoords;
}

async function runWalk(amap: AMapNamespace, anchors: HistoryTrackPoint[], req: ReqFn): Promise<Coord[]> {
  const out: Coord[] = [];
  for (let i = 0; i < anchors.length - 1; i += 1) {
    const a = anchors[i]!;
    const b = anchors[i + 1]!;
    const c = await req(cacheKey("walking", [a, b]), "AMap.Walking", (done) =>
      typeof amap.Walking === "function"
        ? new amap.Walking({ hideMarkers: true }).search(ll(a), ll(b), routeCb(done))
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

function buildDrivingWaypoints(
  ch: HistoryTrackPoint[],
  historicalSamples: CorridorSample[],
): { waypoints: Coord[]; virtualCoords: Coord[] } {
  const waypoints: Coord[] = [];
  const virtualCoords: Coord[] = [];
  let remainingBudget = MAX_DRIVING_WAYPOINTS - Math.max(0, ch.length - 2);
  for (let i = 0; i < ch.length - 1; i += 1) {
    const a = ch[i]!;
    const b = ch[i + 1]!;
    if (i > 0) {
      waypoints.push(ll(a));
    }
    if (historicalSamples.length > 0 && remainingBudget > 0 && ptDist(a, b) > SPARSE_STEP_FOR_HABITUAL_M) {
      const inferred = inferHabitualWaypoints(a, b, historicalSamples, a.timestampMs, b.timestampMs);
      const take = Math.min(MAX_VIRTUAL_PER_STEP, remainingBudget, inferred.length);
      for (let k = 0; k < take; k += 1) {
        const coord = inferred[k]!;
        waypoints.push(coord);
        virtualCoords.push(coord);
        remainingBudget -= 1;
      }
    }
  }
  return { waypoints, virtualCoords };
}

async function runDrive(
  amap: AMapNamespace,
  raw: HistoryTrackPoint[],
  req: ReqFn,
  historicalSamples: CorridorSample[],
  initialPrevHeadingRad: number | null,
): Promise<SubSnapResult | null> {
  const s = capPts(rdp(raw, 40), 35);
  if (s.length < 2) {
    return null;
  }
  const out: HistoryTrackPoint[] = [];
  let matched = false;
  let historyAssisted = false;
  let prevEndHeadingRad = initialPrevHeadingRad;
  for (const ch of s.length <= 18 ? [s] : [s.slice(0, 18), s.slice(17)]) {
    const i0 = Math.max(0, raw.indexOf(ch[0]!));
    const i1 = raw.indexOf(ch[ch.length - 1]!, i0);
    const rawCh = i1 > i0 ? raw.slice(i0, i1 + 1) : ch;
    const { waypoints, virtualCoords } = buildDrivingWaypoints(ch, historicalSamples);
    const chunkPrevHeading = prevEndHeadingRad;
    const c = await req(driveCacheKey(ch, virtualCoords), "AMap.Driving", (done) =>
      typeof amap.Driving === "function"
        ? new amap.Driving({ policy: amap.DrivingPolicy?.MULTI_POLICIES ?? 5, hideMarkers: true }).search(
            ll(ch[0]!),
            ll(ch[ch.length - 1]!),
            { waypoints },
            (st, res) =>
              done(
                st === "complete" ? pickBestRoute(rawCh, extractCandidates(res), 220, historicalSamples, chunkPrevHeading) : [],
                st === "complete" ? null : toQuotaErrorPayload(st, res),
              ),
          )
        : done([], null),
    );
    const ok = passesFidelityGate(rawCh, c, 220);
    matched ||= ok;
    let pts: HistoryTrackPoint[];
    if (ok) {
      const historySupportRatio = historicalSamples.length > 0
        ? computeCorridorSupport(c, historicalSamples, rawCh[0]!.timestampMs, rawCh[rawCh.length - 1]!.timestampMs)
        : 0;
      if (historySupportRatio >= HISTORY_ASSIST_MIN_SUPPORT || virtualCoords.length > 0) {
        historyAssisted = true;
      }
      const bonus = computeFitHeadingPrismBonus(rawCh, c);
      pts = projectPts(rawCh, c, (l, r) =>
        drivingBaseScore(ptDist(l, r), Math.max(0, r.timestampMs - l.timestampMs)) + 0.35 * historySupportRatio + bonus,
      );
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
): Promise<SnapLegResult | null> {
  const anchors = leg.anchors ?? leg.points;
  const n = anchors.length;
  if (n < 2) {
    return null;
  }
  const spline = leg.anchors ? leg.points : fitClothoidTrack(anchors);
  // Record each raw anchor index inside the spline array.
  let scan = 0;
  const idx = anchors.map((a) => {
    let f = scan;
    while (f < spline.length && !samePt(spline[f]!, a)) {
      f += 1;
    }
    return f < spline.length ? (scan = f) : Math.min(scan, spline.length - 1);
  });
  const out: HistoryTrackPoint[] = [];
  let changed = false;
  let historyAssisted = false;
  let prevEndHeadingRad: number | null = null;
  for (let s = 0, e = 0; s < n - 1; s = e) {
    if (!active()) {
      return null;
    }
    const m = stepMode(anchors[s]!, anchors[s + 1]!);
    e = s + 1;
    while (e < n - 1 && stepMode(anchors[e]!, anchors[e + 1]!) === m) {
      e += 1;
    }
    const sub = anchors.slice(s, e + 1);
    let fitted: HistoryTrackPoint[] | null = null;
    if (m && pathDist(sub.map(ll)) >= 80) {
      if (m === "walking") {
        const wa = capPts(rdp(sub, 25), 4);
        const wc = wa.length >= 2 ? await runWalk(amap, wa, req) : [];
        if (passesFidelityGate(sub, wc, 120)) {
          const rms = computeRmsMeters(sub, wc);
          fitted = projectPts(sub, wc, (l, r) => {
            const stepDt = Math.max(0, r.timestampMs - l.timestampMs);
            const stepM = ptDist(l, r);
            if (stepDt <= 480_000 && stepM <= 800) {
              return clamp(0.86 + (rms <= 15 ? 0.06 : rms <= 40 ? 0.02 : -0.04), 0.8, 0.92);
            }
            return clamp(0.62 + (rms <= 20 ? 0.04 : rms <= 60 ? 0.01 : -0.04), 0.3, 0.98);
          });
          prevEndHeadingRad = routeEndHeadingRad(wc);
        } else {
          prevEndHeadingRad = null;
        }
      } else {
        const gc = isDenseGrasp(sub) ? await runGrasp(amap, sub, req) : [];
        if (passesFidelityGate(sub, gc, 220)) {
          const rms = computeRmsMeters(sub, gc);
          const graspScore = clamp(0.94 + (rms <= 15 ? 0.04 : rms <= 40 ? 0.01 : rms <= 100 ? -0.02 : -0.04), 0.9, 0.98);
          fitted = projectPts(sub, gc, () => graspScore);
          prevEndHeadingRad = routeEndHeadingRad(gc);
        } else {
          const driveRes = await runDrive(amap, sub, req, historicalSamples, prevEndHeadingRad);
          if (driveRes) {
            fitted = driveRes.points;
            historyAssisted ||= driveRes.historyAssisted;
            prevEndHeadingRad = driveRes.endHeadingRad;
          } else {
            prevEndHeadingRad = null;
          }
        }
      }
    } else {
      prevEndHeadingRad = null;
    }
    changed ||= fitted !== null;
    const fallback = fitted ?? (leg.anchors ? spline.slice(idx[s]!, idx[e]! + 1) : fitClothoidTrack(sub));
    for (const p of fallback) {
      if (!out.length || !samePt(out[out.length - 1]!, p)) {
        out.push(p);
      }
    }
  }
  return changed ? { points: out, historyAssisted } : null;
}

/** Matches trip legs to AMap roads with telemetry, history, and confidence scores. */
export class RoadSnapService {
  private readonly _b: GeocoderDailyBudget;
  private readonly _c: PersistentLruCache<Coord[]>;
  private readonly _q: SerialQuotaQueue;
  private readonly _n: () => number;
  private readonly _tm: number;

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

  configure(options: { dailyCap?: number }): void {
    if ("dailyCap" in options) {
      this._b.setDailyCap(options.dailyCap);
    }
  }

  clearPending(): void {
    this._q.clearPending();
  }

  async snapLegs(input: SnapLegsInput): Promise<HistoryTripLeg[]> {
    const { amap, enableRoadSnap, legs, trackerEntries, historicalSamples = [], coordType = "wgs84" } = input;
    if (!enableRoadSnap || !amap || legs.length === 0) {
      return legs;
    }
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
      const res = await snapLeg(amap, inputLeg, () => epoch === this._q.epoch, req, historicalSamples);
      if (epoch !== this._q.epoch) {
        return legs;
      }
      if (res) {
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
      q.enqueue(
        epoch,
        async () => {
          if (!alive() || !b.canConsume() || !(await q.waitRateLimit(epoch)) || !alive() || !b.canConsume()) return cancel();
          try {
            await loadAllowedPlugins(amap, [plugin], { enableGeocoder: false, enableZoneEdit: false, isAdmin: false, enableRoadSnap: true }, tm);
          } catch (err) {
            b.recordRemoteError(toQuotaErrorPayload("error", err));
            return cancel();
          }
          if (!alive() || !b.consume()) return cancel();
          q.markInvoked();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done: DoneFn = (c, err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            q.unregisterCancel(cancel);
            if (err) b.recordRemoteError(err);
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
