import { clamp, isPlainObject, uniq } from "es-toolkit";
import { fitClothoidTrack } from "../geo/clothoid";
import { haversineDistanceMeters, toGcj02, toWgs84 } from "../geo/coord-transform";
import { extractMotionAttrs, smoothTrackRts } from "../geo/kinematics";
import { isBlackoutGap, planeScale, ptDist } from "../geo/spline";
import type { HomeAssistant } from "../types/config";
import type { ParsedMapEntity } from "./entities";

export interface HistoryTrackPoint {
  timestampMs: number;
  rawLng: number;
  rawLat: number;
  gcjLng: number;
  gcjLat: number;
  wgsLng: number;
  wgsLat: number;
  gpsAccuracy?: number | null;
  state: string;
  zoneId: string | null;
  zoneLabel: string | null;
  uncertainGap?: boolean;
  courseDeg?: number | null;
  speedMps?: number | null;
  headingRad?: number;
  confidence?: "high" | "inferred" | "gap";
  confidenceScore?: number;
}

export interface HistoryTripLeg {
  index: number;
  startMs: number;
  endMs: number;
  distanceMeters: number;
  points: HistoryTrackPoint[];
  anchors?: HistoryTrackPoint[];
  historyAssisted?: boolean;
}

export interface TrackConfidenceSummary {
  overallPct: number;
  verifiedPct: number;
  simulatedPct: number;
  historyAssisted: boolean;
  fallbackReason?: string | null;
}

export interface TrackSegment {
  index: number;
  path: [number, number][];
  strokeColor: string;
  startMs: number;
  endMs: number;
  legIndex?: number;
  legCount?: number;
  strokeWeight?: number;
  strokeOpacity?: number;
  strokeStyle?: "solid" | "dashed";
  strokeDasharray?: number[];
  confidence?: "high" | "inferred" | "gap";
  confidenceScore?: number;
  showDir?: boolean;
  isOutline?: boolean;
  outlineColor?: string;
  borderWeight?: number;
  zIndex?: number;
}

export interface ZoneActivityItem {
  key: string;
  zoneId: string | null;
  label: string;
  zoneColor: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  isCurrent: boolean;
  gcjLng: number | null;
  gcjLat: number | null;
}

export interface PlaybackSample {
  timestampMs: number;
  gcjLng: number;
  gcjLat: number;
  state: string;
  zoneId: string | null;
  zoneLabel: string | null;
  confidence?: "high" | "inferred" | "gap";
  confidenceScore?: number;
}

export interface PlaybackSchedule {
  cumProgress: number[];
  totalDistanceMeters: number;
}

export interface EntityHistoryResult {
  entityId: string;
  hours: number;
  disabled: boolean;
  points: HistoryTrackPoint[];
  legs: HistoryTripLeg[];
  segments: TrackSegment[];
  zoneActivity: ZoneActivityItem[];
  fetchedAtMs: number;
  entries?: NormalizedHistoryEntry[];
  entityNames?: Record<string, string>;
}

export interface ExtendInProgressOriginParams {
  base: EntityHistoryResult;
  priorEntityEntries: NormalizedHistoryEntry[];
  entity: ParsedMapEntity;
  zones: ParsedMapEntity[];
  isDark?: boolean;
  entityNames?: Record<string, string>;
  maxLookbackMs?: number;
}

export interface NormalizedHistoryEntry {
  timestampMs: number;
  state: string;
  attributes: Record<string, unknown>;
}

export interface FetchEntityHistoryParams {
  hass: HomeAssistant | undefined;
  entity: ParsedMapEntity;
  zones: ParsedMapEntity[];
  hoursToShow: number;
  nowMs?: number;
  isDark?: boolean;
  entityNames?: Record<string, string>;
}

export interface CompressZoneActivityParams {
  entity: ParsedMapEntity;
  entries: NormalizedHistoryEntry[];
  zones: ParsedMapEntity[];
  nowMs?: number;
  entityNames?: Record<string, string>;
}

export interface BuildGradientSegmentsOptions {
  minSegments?: number;
  maxSegments?: number;
  isDark?: boolean;
}

export interface BuildLegTrackSegmentsOptions extends BuildGradientSegmentsOptions {
  focusedLegIndex?: number | null;
  activeTimestampMs?: number | null;
}

interface ResolvedPlace {
  placeKey: string;
  zoneId: string | null;
  zoneLabel: string | null;
  label: string;
  zoneColor: string;
  zoneGcjLng: number | null;
  zoneGcjLat: number | null;
}

const DARK_STOPS = ["#38bdf8", "#2563eb", "#818cf8"] as const;
const LIGHT_STOPS = ["#0ea5e9", "#0284c7", "#4f46e5"] as const;
const DARK_MUTED = "#475569";
const LIGHT_MUTED = "#94a3b8";
const DARK_OUTLINE = "#0b1120";
const LIGHT_OUTLINE = "#ffffff";
const AWAY_COLOR = "#64748b";
const HOME_COLOR = "#03a9f4";
const MS_PER_HOUR = 3_600_000;
const STATIONARY_STEP_METERS = 20;
const MAX_DWELL_WEIGHT_RATIO = 0.04;
const DWELL_FULL_PAUSE_MS = 30 * 60_000;
const DWELL_CLUSTER_MS = 5 * 60_000;
const DWELL_RADIUS_M = 45;
const DWELL_ZONE_RADIUS_M = 300;
const GAP_SPLIT_MS = 10 * 60_000;
const MIN_LEG_METERS = 45;
const INTRINSIC_VAR_M2 = 225; // sigma_0 = 15 m building/room micro-scale
const CHI2_2_95 = 5.991;
const CHI2_R = Math.sqrt(CHI2_2_95);
const TRANSIENT_BLIP_MAX_MS = 45_000;
const ORIGIN_MAX_GAP_MS = 45 * 60_000;
const ORIGIN_DWELL_TAIL_MS = 30 * 60_000;
const ORIGIN_LOOKBACK_MS = 3 * MS_PER_HOUR;
const isTransientAwayKey = (k: string) =>
  k === "persons:" || k === "count:0" || k === "state:not_home" || k === "state:unavailable" || k === "state:unknown";

const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function parseTs(raw: Record<string, unknown>): number | null {
  if (isFin(raw.lu)) {
    return Math.round(raw.lu * 1000);
  }
  if (isFin(raw.lc)) {
    return Math.round(raw.lc * 1000);
  }
  const iso = isStr(raw.last_updated) ? raw.last_updated : isStr(raw.last_changed) ? raw.last_changed : "";
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  const num = typeof raw.last_updated === "number" ? raw.last_updated : raw.last_changed;
  return isFin(num) ? num : null;
}

/** Normalizes compressed and full Home Assistant history entries in ascending time sequence. */
export function normalizeHistoryEntries(rawEntries: unknown[]): NormalizedHistoryEntry[] {
  const out: NormalizedHistoryEntry[] = [];
  for (const item of rawEntries) {
    if (!isPlainObject(item)) {
      continue;
    }
    const timestampMs = parseTs(item);
    if (timestampMs === null || !Number.isFinite(timestampMs)) {
      continue;
    }
    out.push({
      timestampMs,
      state: typeof item.s === "string" ? item.s : typeof item.state === "string" ? item.state : "",
      attributes: isPlainObject(item.a) ? item.a : isPlainObject(item.attributes) ? item.attributes : {},
    });
  }
  return out.sort((a, b) => a.timestampMs - b.timestampMs);
}

function validCoords(attrs: Record<string, unknown>): [number, number] | null {
  const lat = attrs.latitude;
  const lng = attrs.longitude;
  return isFin(lat) && isFin(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && (lat !== 0 || lng !== 0) ? [lng, lat] : null;
}

function zonePlace(z: ParsedMapEntity): ResolvedPlace {
  return {
    placeKey: `zone:${z.entityId}`,
    zoneId: z.entityId,
    zoneLabel: z.displayName,
    label: z.displayName,
    zoneColor: z.zoneColor,
    zoneGcjLng: z.gcjLng,
    zoneGcjLat: z.gcjLat,
  };
}

const STATE_LABELS: Record<string, string> = { not_home: "离家", unavailable: "不可用", unknown: "未知" };
const statePlace = (placeKey: string, label: string, zoneColor = AWAY_COLOR, zoneLabel: string | null = null): ResolvedPlace => ({
  placeKey, zoneId: null, zoneLabel, label, zoneColor, zoneGcjLng: null, zoneGcjLat: null,
});

function resolvePlace(state: string, gcj: [number, number] | null, zones: ParsedMapEntity[]): ResolvedPlace {
  const trimmed = state.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed && lower !== "home" && !STATE_LABELS[lower]) {
    const byState = zones.find((z) => [z.displayName, z.rawName, z.entityId, z.entityId.replace(/^zone\./, "")].some((s) => s.toLowerCase() === lower));
    if (byState) return zonePlace(byState);
  }
  if (trimmed === "home") {
    const home = zones.find((z) => z.entityId === "zone.home");
    return home ? zonePlace(home) : statePlace("state:home", "家", HOME_COLOR, "家");
  }
  if (gcj) {
    let best: ParsedMapEntity | null = null;
    for (const z of zones) {
      if (z.hasLocation && z.gcjLng !== null && z.gcjLat !== null && haversineDistanceMeters(gcj[0], gcj[1], z.gcjLng, z.gcjLat) <= z.radius && (!best || z.radius < best.radius || (z.radius === best.radius && z.entityId === "zone.home"))) {
        best = z;
      }
    }
    if (best) return zonePlace(best);
  }
  const key = trimmed || "unknown";
  return statePlace(`state:${key}`, STATE_LABELS[key] ?? key);
}

function pushAct<T extends { k: string; startMs: number; lastMs: number }>(groups: T[], item: T): T | undefined {
  const last = groups[groups.length - 1];
  if (last && last.k === item.k) {
    last.lastMs = item.lastMs;
    return last;
  }
  groups.push(item);
  return undefined;
}

function buildActivityItems<T extends { k: string; label: string; zoneId: string | null; zoneColor: string; startMs: number; lastMs: number; lng: number | null; lat: number | null }>(
  groups: T[],
  keyPrefix: string,
  nowMs?: number,
): ZoneActivityItem[] {
  return groups
    .map((g, i) => {
      const next = groups[i + 1];
      const endMs = next ? next.startMs : Math.max(g.lastMs, nowMs ?? g.lastMs);
      return {
        key: `${keyPrefix}${g.k}:${g.startMs}`,
        zoneId: g.zoneId,
        label: g.label,
        zoneColor: g.zoneColor,
        startMs: g.startMs,
        endMs,
        durationMs: Math.max(0, endMs - g.startMs),
        isCurrent: i === groups.length - 1,
        gcjLng: g.lng,
        gcjLat: g.lat,
      };
    })
    .reverse();
}

function coalesceTransientBlips<T extends { k: string; startMs: number; lastMs: number; lng: number | null; lat: number | null }>(groups: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const cur = groups[i]!;
    const prev = out[out.length - 1];
    const nxt = groups[i + 1];
    if (
      prev
      && nxt
      && isTransientAwayKey(cur.k)
      && !isTransientAwayKey(prev.k)
      && prev.k === nxt.k
      && nxt.startMs - cur.startMs >= 0
      && nxt.startMs - cur.startMs < TRANSIENT_BLIP_MAX_MS
    ) {
      prev.lastMs = nxt.lastMs;
      if (prev.lng === null && nxt.lng !== null) {
        prev.lng = nxt.lng;
        prev.lat = nxt.lat;
      }
      i += 1;
      continue;
    }
    out.push(cur);
  }
  return out;
}

/** Merges adjacent history entries with the same location or occupancy state, newest first. */
export function compressZoneActivity(params: CompressZoneActivityParams): ZoneActivityItem[] {
  const sorted = [...params.entries].sort((a, b) => a.timestampMs - b.timestampMs);
  const { entity, zones, nowMs, entityNames } = params;
  const groups: Array<{ k: string; label: string; zoneId: string | null; zoneColor: string; startMs: number; lastMs: number; lng: number | null; lat: number | null }> = [];
  if (entity.domain === "zone") {
    for (const e of sorted) {
      let snap: [string, string] | null = null;
      const persons = e.attributes.persons;
      if (Array.isArray(persons)) {
        const ids = uniq(persons.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)).sort();
        snap = ids.length ? [`persons:${ids.join(",")}`, `${ids.length} 人（${ids.map((id) => entityNames?.[id] || id.replace(/^person\./, "")).join("、")}）`] : ["persons:", "此地无人"];
      } else {
        const t = e.state.trim(), r = Math.round(Number(t));
        if (t && t !== "unavailable" && t !== "unknown" && Number.isFinite(Number(t)) && Number(t) >= 0) {
          snap = [`count:${r}`, r ? `${r} 人` : "此地无人"];
        }
      }
      if (snap) pushAct(groups, { k: snap[0], label: snap[1], zoneId: entity.entityId, zoneColor: entity.zoneColor, startMs: e.timestampMs, lastMs: e.timestampMs, lng: entity.gcjLng, lat: entity.gcjLat });
    }
    return buildActivityItems(coalesceTransientBlips(groups), `${entity.entityId}:`, nowMs);
  }
  for (const e of sorted) {
    const raw = validCoords(e.attributes);
    const gcj = raw ? toGcj02(raw[0], raw[1], entity.coordType) : null;
    if (!gcj && (e.state === "unavailable" || e.state === "unknown" || !e.state)) continue;
    const p = resolvePlace(e.state, gcj, zones);
    const lng = gcj ? gcj[0] : p.zoneGcjLng, lat = gcj ? gcj[1] : p.zoneGcjLat;
    const prev = pushAct(groups, { k: p.placeKey, label: p.label, zoneId: p.zoneId, zoneColor: p.zoneColor, startMs: e.timestampMs, lastMs: e.timestampMs, lng, lat });
    if (prev && prev.lng === null && lng !== null) {
      prev.lng = lng;
      prev.lat = lat;
    }
  }
  return buildActivityItems(coalesceTransientBlips(groups), "", nowMs);
}

const hex2 = (a: number, b: number, f: number) => Math.round(clamp(a + (b - a) * f, 0, 255)).toString(16).padStart(2, "0");

function interpColor(stops: readonly [string, string, string], ratio: number): string {
  const t = clamp(ratio, 0, 1);
  const [a, b, f] = t <= 0.5 ? [stops[0], stops[1], t * 2] : [stops[1], stops[2], (t - 0.5) * 2];
  const c1 = Number.parseInt(a.slice(1), 16);
  const c2 = Number.parseInt(b.slice(1), 16);
  return `#${hex2((c1 >> 16) & 255, (c2 >> 16) & 255, f)}${hex2((c1 >> 8) & 255, (c2 >> 8) & 255, f)}${hex2(c1 & 255, c2 & 255, f)}`;
}

/** Samples the track gradient color for normalized progress in [0, 1]. */
export function sampleTrackGradientColor(t: number, isDark: boolean): string {
  return interpColor(isDark ? DARK_STOPS : LIGHT_STOPS, t);
}

/** Returns timestamp intervals for blackout gaps in a track point array. */
export function findBlackoutGaps(points: HistoryTrackPoint[]): Array<[number, number]> {
  const gaps: Array<[number, number]> = [];
  for (let i = 1; i < points.length; i += 1) {
    if (isBlackoutGap(points[i - 1]!, points[i]!)) {
      gaps.push([points[i - 1]!.timestampMs, points[i]!.timestampMs]);
    }
  }
  return gaps;
}

/** Checks whether a span falls inside an un-snapped blackout gap. */
export function isSpanInBlackoutGap(
  startMs: number,
  endMs: number,
  legPoints: HistoryTrackPoint[],
  gaps: Array<[number, number]>,
): boolean {
  const mid = (startMs + endMs) * 0.5;
  const matched = gaps.find(
    ([g0, g1]) => startMs < g1 && endMs > g0 && ((mid >= g0 && mid <= g1) || (g0 >= startMs && g1 <= endMs)),
  );
  if (!matched) {
    return false;
  }
  const [g0, g1] = matched;
  const spanPts = legPoints.filter((p) => p.timestampMs >= g0 && p.timestampMs <= g1);
  return !(spanPts.length > 2 && spanPts.some((p) => p.confidence !== "gap"));
}

/** Computes normalized distance progress in [0, 1] along track points. */
export function computeNormT(points: HistoryTrackPoint[]): number[] {
  const n = points.length;
  const t0 = points[0]!.timestampMs;
  const spanMs = points[n - 1]!.timestampMs - t0;
  const cum = [0];
  for (let i = 1; i < n; i += 1) cum.push(cum[i - 1]! + ptDist(points[i - 1]!, points[i]!));
  const total = cum[n - 1]!;
  return total > 1
    ? cum.map((d) => d / total)
    : points.map((p, i) => (spanMs > 0 ? (p.timestampMs - t0) / spanMs : i / (n - 1)));
}

/** Selects the primary trip leg index from focus and playback timestamp. */
export function resolvePrimaryLegIndex(
  legs: HistoryTripLeg[],
  focusedLegIndex: number | null | undefined,
  activeTs: number | null,
): { primaryIdx: number; dimOthers: boolean } {
  const hasFocus = focusedLegIndex != null && focusedLegIndex >= 0 && focusedLegIndex < legs.length;
  let primaryIdx = legs.length - 1;
  if (hasFocus) {
    primaryIdx = focusedLegIndex!;
  } else if (activeTs !== null) {
    let found = legs.findIndex((l) => activeTs >= l.startMs && activeTs <= l.endMs);
    if (found < 0) {
      found = 0;
      for (let i = 0; i < legs.length; i += 1) {
        if (legs[i]!.startMs <= activeTs) found = i;
      }
    }
    primaryIdx = found;
  }
  return { primaryIdx, dimOthers: hasFocus || activeTs !== null };
}

function legDist(points: HistoryTrackPoint[]): number {
  let d = 0;
  for (let i = 1; i < points.length; i += 1) {
    d += ptDist(points[i - 1]!, points[i]!);
  }
  return d;
}

function pointSigmaM(p: HistoryTrackPoint): number {
  return clamp(isFin(p.gpsAccuracy) ? p.gpsAccuracy : 18, 8, 500);
}

function pointVarM2(p: HistoryTrackPoint): number {
  const s = pointSigmaM(p);
  return s * s + INTRINSIC_VAR_M2;
}

/** Removes coarse jumps, single-point V-spikes, and ping-pong bounces, and keeps endpoints. */
export function cleanTrackPoints(points: HistoryTrackPoint[]): HistoryTrackPoint[] {
  if (points.length <= 2) {
    return points.slice();
  }
  const out: HistoryTrackPoint[] = [points[0]!];
  const isAcc = (p: HistoryTrackPoint) => isFin(p.gpsAccuracy) && p.gpsAccuracy <= 100;
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = out[out.length - 1]!;
    const cur = points[i]!;
    const next = points[i + 1]!;
    const d1 = ptDist(prev, cur);
    const d2 = ptDist(cur, next);
    const dSpan = ptDist(prev, next);
    const minJump = Math.min(d1, d2);
    const vSum = pointVarM2(prev) + pointVarM2(next);
    const sameSpot = (dSpan * dSpan) / vSum <= CHI2_2_95 || sameDwell(prev, next);
    const coarse =
      isFin(cur.gpsAccuracy)
      && ((cur.gpsAccuracy > 160 && (isAcc(prev) || isAcc(next)) && dSpan < minJump * 0.8)
        || (sameSpot && cur.gpsAccuracy >= 55 && minJump > 45 && dSpan < 0.35 * minJump));
    const vSpike = next.timestampMs - prev.timestampMs <= GAP_SPLIT_MS && d1 > 350 && d2 > 350 && dSpan < Math.min(120, 0.25 * minJump);
    const pingPong =
      next.timestampMs - prev.timestampMs <= GAP_SPLIT_MS
      && sameSpot
      && minJump > Math.max(55, CHI2_R * Math.sqrt(vSum))
      && dSpan < Math.min(45, 0.25 * minJump);
    if (!coarse && !vSpike && !pingPong) {
      out.push(cur);
    }
  }
  out.push(points[points.length - 1]!);
  return out;
}

function sameDwell(anchor: HistoryTrackPoint, candidate: HistoryTrackPoint): boolean {
  const d = ptDist(anchor, candidate);
  if (d <= DWELL_RADIUS_M) {
    return true;
  }
  return anchor.zoneId !== null && anchor.zoneId === candidate.zoneId && d <= DWELL_ZONE_RADIUS_M;
}

function pickSettledDwellPoint(points: HistoryTrackPoint[], start: number, end: number): HistoryTrackPoint {
  if (end <= start) {
    return points[start]!;
  }
  const interior: number[] = [];
  for (let k = start + 1; k <= end; k += 1) {
    const acc = points[k]!.gpsAccuracy;
    if (!isFin(acc) || acc <= 65) {
      interior.push(k);
    }
  }
  const candidates =
    interior.length > 0 ? [start, ...interior] : Array.from({ length: end - start + 1 }, (_, idx) => start + idx);
  let bestK = start;
  let bestScore = Infinity;
  for (const k of candidates) {
    const pk = points[k]!;
    let score = 1.5 * pointSigmaM(pk) + (k === start ? 35 : 0);
    for (let q = start; q <= end; q += 1) {
      score += ptDist(pk, points[q]!);
    }
    if (score < bestScore) {
      bestScore = score;
      bestK = k;
    }
  }
  return points[bestK]!;
}

/** Computes the maximum distance in meters across up to six spatial extremes in O(n) time. */
export function maxTrackSpreadMeters(points: HistoryTrackPoint[]): number {
  const n = points.length;
  if (n < 2) {
    return 0;
  }
  let minLngIdx = 0;
  let maxLngIdx = 0;
  let minLatIdx = 0;
  let maxLatIdx = 0;
  for (let i = 1; i < n; i += 1) {
    const p = points[i]!;
    if (p.gcjLng < points[minLngIdx]!.gcjLng) minLngIdx = i;
    if (p.gcjLng > points[maxLngIdx]!.gcjLng) maxLngIdx = i;
    if (p.gcjLat < points[minLatIdx]!.gcjLat) minLatIdx = i;
    if (p.gcjLat > points[maxLatIdx]!.gcjLat) maxLatIdx = i;
  }
  const extremes = uniq([0, n - 1, minLngIdx, maxLngIdx, minLatIdx, maxLatIdx]);
  let maxDist = 0;
  for (let a = 0; a < extremes.length; a += 1) {
    const pa = points[extremes[a]!]!;
    for (let b = a + 1; b < extremes.length; b += 1) {
      const d = ptDist(pa, points[extremes[b]!]!);
      if (d > maxDist) {
        maxDist = d;
      }
    }
  }
  return maxDist;
}

export interface MoveSignificance {
  significant: boolean;
  rgMeters: number;
  spanMeters: number;
  reducedChi2: number;
  sigmaEffMeters: number;
}

/** Computes whether a track point array shows statistically significant movement. */
export function computeMoveSignificance(points: HistoryTrackPoint[]): MoveSignificance {
  const m = points.length;
  if (m < 2) {
    return { significant: false, rgMeters: 0, spanMeters: 0, reducedChi2: 0, sigmaEffMeters: 0 };
  }
  const grossM = legDist(points);
  const spanMeters = maxTrackSpreadMeters(points);
  const p0 = points[0]!;
  const mLng = planeScale(p0.gcjLat);
  const xs: number[] = [];
  const ys: number[] = [];
  const vs: number[] = [];
  let sx = 0;
  let sy = 0;
  let wSum = 0;
  for (let k = 0; k < m; k += 1) {
    const p = points[k]!;
    const x = (p.gcjLng - p0.gcjLng) * mLng;
    const y = (p.gcjLat - p0.gcjLat) * 111_320;
    const v = pointVarM2(p);
    xs.push(x);
    ys.push(y);
    vs.push(v);
    sx += x / v;
    sy += y / v;
    wSum += 1 / v;
  }
  const muX = sx / wSum;
  const muY = sy / wSum;
  let chi2 = 0;
  for (let k = 0; k < m; k += 1) {
    const dx = xs[k]! - muX;
    const dy = ys[k]! - muY;
    chi2 += (dx * dx + dy * dy) / vs[k]!;
  }
  const sigmaEffMeters = Math.sqrt(m / wSum);
  const rgMeters = Math.sqrt(chi2 / wSum);
  const reducedChi2 = chi2 / (2 * (m - 1));
  let isOscillation = false;
  if (m >= 5 && spanMeters < 250) {
    let px = 0;
    let py = 0;
    let hasPrev = false;
    let turnCount = 0;
    let cosSum = 0;
    for (let k = 1; k < m; k += 1) {
      const dx = xs[k]! - xs[k - 1]!;
      const dy = ys[k]! - ys[k - 1]!;
      const len = Math.hypot(dx, dy);
      if (len < 8) continue;
      const ux = dx / len;
      const uy = dy / len;
      if (hasPrev) {
        cosSum += px * ux + py * uy;
        turnCount += 1;
      }
      px = ux;
      py = uy;
      hasPrev = true;
    }
    const eta = spanMeters / Math.max(1, grossM);
    isOscillation = turnCount >= 2 && eta < 0.22 && cosSum / turnCount < -0.2;
  }
  const significant =
    grossM >= MIN_LEG_METERS
    && spanMeters >= Math.max(MIN_LEG_METERS, CHI2_R * sigmaEffMeters)
    && rgMeters >= Math.max(18, 0.95 * sigmaEffMeters)
    && reducedChi2 >= 1.15
    && !isOscillation;
  return { significant, rgMeters, spanMeters, reducedChi2, sigmaEffMeters };
}

/** Splits a cleaned track into moving trip legs between stationary stays. */
export function splitTrackIntoLegs(points: HistoryTrackPoint[]): HistoryTripLeg[] {
  const n = points.length;
  if (n < 2) {
    return [];
  }
  const legs: HistoryTripLeg[] = [];
  let cur: HistoryTrackPoint[] = [];
  const mkLeg = (index: number, raw: HistoryTrackPoint[], distanceMeters: number): HistoryTripLeg => {
    const sm = smoothTrackRts(raw);
    return {
      index,
      startMs: sm[0]!.timestampMs,
      endMs: sm[sm.length - 1]!.timestampMs,
      distanceMeters,
      anchors: sm,
      points: fitClothoidTrack(sm),
    };
  };
  const flush = () => {
    if (cur.length >= 2 && computeMoveSignificance(cur).significant) {
      legs.push(mkLeg(legs.length, cur, legDist(cur)));
    }
    cur = [];
  };

  let i = 0;
  while (i < n) {
    const anchor = points[i]!;
    const mLng = planeScale(anchor.gcjLat);
    let sx = 0;
    let sy = 0;
    let wSum = 1 / pointVarM2(anchor);
    const stopZoneId = anchor.zoneId;
    const inStop = (p: HistoryTrackPoint): [number, number, number] | null => {
      const x = (p.gcjLng - anchor.gcjLng) * mLng;
      const y = (p.gcjLat - anchor.gcjLat) * 111_320;
      const dMu = Math.hypot(x - sx / wSum, y - sy / wSum);
      const v = pointVarM2(p);
      return dMu <= Math.max(DWELL_RADIUS_M, CHI2_R * Math.sqrt(v + 1 / wSum))
        || (stopZoneId !== null && p.zoneId === stopZoneId && dMu <= DWELL_ZONE_RADIUS_M)
        ? [x, y, 1 / v]
        : null;
    };
    let end = i;
    while (end + 1 < n) {
      let hit = inStop(points[end + 1]!);
      if (hit) {
        end += 1;
      } else if (
        end + 2 < n
        && points[end + 2]!.timestampMs - points[end]!.timestampMs <= DWELL_CLUSTER_MS
        && (hit = inStop(points[end + 2]!))
      ) {
        end += 2;
      } else {
        break;
      }
      sx += hit[2] * hit[0];
      sy += hit[2] * hit[1];
      wSum += hit[2];
    }
    if (
      end > i
      && (points[end]!.timestampMs - anchor.timestampMs >= DWELL_CLUSTER_MS
        || (end === n - 1 && anchor.zoneId !== null && points[end]!.zoneId === anchor.zoneId))
    ) {
      const settled = pickSettledDwellPoint(points, i, end);
      if (cur.length > 0) {
        cur.push(anchor);
        if (ptDist(anchor, settled) >= 18) {
          let kPt = settled;
          for (let k = i + 1; k <= end; k += 1) {
            if (ptDist(points[k]!, settled) <= 25) {
              kPt = points[k]!;
              break;
            }
          }
          const walkMs = Math.max(15_000, Math.round((ptDist(anchor, settled) / 4.5) * 1000));
          const arrivalTs = Math.max(anchor.timestampMs + 1000, Math.min(kPt.timestampMs, anchor.timestampMs + walkMs));
          cur.push({ ...settled, timestampMs: arrivalTs });
        }
        flush();
      }
      if (end < n - 1) {
        const exitPt = points[end]!;
        if (ptDist(settled, exitPt) >= 18) {
          const walkMs = Math.max(15_000, Math.round((ptDist(settled, exitPt) / 4.5) * 1000));
          const departTs = Math.min(exitPt.timestampMs - 1000, Math.max(anchor.timestampMs, exitPt.timestampMs - walkMs));
          cur = departTs < exitPt.timestampMs ? [{ ...settled, timestampMs: departTs }, exitPt] : [exitPt];
        } else {
          cur = [exitPt];
        }
      } else {
        cur = [];
      }
      i = end + 1;
      continue;
    }
    cur.push(anchor);
    if (i > 0 && i < n - 1 && cur.length >= 2) {
      const next = points[i + 1]!;
      const dt = next.timestampMs - anchor.timestampMs;
      let split = false;
      if (dt >= GAP_SPLIT_MS) {
        const speedMph = ptDist(anchor, next) / (dt / MS_PER_HOUR);
        const zoneSwitch = anchor.zoneId !== null && next.zoneId !== anchor.zoneId;
        split = zoneSwitch || speedMph < 1_500;
      }
      if (!split) {
        const prev = points[i - 1]!;
        const vx1 = (anchor.gcjLng - prev.gcjLng) * mLng;
        const vy1 = (anchor.gcjLat - prev.gcjLat) * 111_320;
        const vx2 = (next.gcjLng - anchor.gcjLng) * mLng;
        const vy2 = (next.gcjLat - anchor.gcjLat) * 111_320;
        const dPrev = Math.hypot(vx1, vy1);
        const dNext = Math.hypot(vx2, vy2);
        const dtPrev = anchor.timestampMs - prev.timestampMs;
        const dtNext = next.timestampMs - anchor.timestampMs;
        if (
          dPrev >= 400
          && dNext >= 400
          && (dtPrev >= 240_000 || dtNext >= 240_000)
          && (vx1 * vx2 + vy1 * vy2) / (dPrev * dNext) < -0.45
        ) {
          split = true;
        }
      }
      if (split) {
        flush();
        cur = [anchor];
      }
    }
    i += 1;
  }
  flush();

  return legs;
}

/** Flattens trip legs into one monotonic track point array without adjacent duplicates. */
export function reassembleTrackPoints(
  legs: HistoryTripLeg[],
  fallbackPoints: HistoryTrackPoint[] = [],
): HistoryTrackPoint[] {
  if (legs.length === 0) {
    return fallbackPoints.length > 0 ? [pickSettledDwellPoint(fallbackPoints, 0, fallbackPoints.length - 1)] : [];
  }
  const out: HistoryTrackPoint[] = [];
  for (const leg of legs) {
    for (const pt of leg.points) {
      const last = out[out.length - 1];
      if (
        last
        && last.timestampMs === pt.timestampMs
        && Math.abs(last.gcjLng - pt.gcjLng) < 1e-7
        && Math.abs(last.gcjLat - pt.gcjLat) < 1e-7
      ) {
        continue;
      }
      out.push(pt);
    }
  }
  return out.length >= 2 ? out : fallbackPoints.slice();
}

function sliceGradient(points: HistoryTrackPoint[], count: number, stops: readonly [string, string, string]): TrackSegment[] {
  const n = points.length;
  const startMs = points[0]!.timestampMs;
  const endMs = points[n - 1]!.timestampMs;
  const normT = computeNormT(points);
  const bounds = Array.from({ length: count + 1 }, (_, k) => {
    const t = k / count;
    if (k === 0) return { c: [points[0]!.gcjLng, points[0]!.gcjLat] as [number, number], fi: 0, ms: startMs };
    if (k === count) return { c: [points[n - 1]!.gcjLng, points[n - 1]!.gcjLat] as [number, number], fi: n - 1, ms: endMs };
    let i = 0;
    while (i < n - 1 && normT[i]! < t) i += 1;
    const cur = points[i]!, prev = points[Math.max(0, i - 1)]!;
    const a = i > 0 && normT[i]! > normT[i - 1]! ? (t - normT[i - 1]!) / (normT[i]! - normT[i - 1]!) : 0;
    return i === 0 || normT[i] === t
      ? { c: [cur.gcjLng, cur.gcjLat] as [number, number], fi: i, ms: cur.timestampMs }
      : { c: [prev.gcjLng + (cur.gcjLng - prev.gcjLng) * a, prev.gcjLat + (cur.gcjLat - prev.gcjLat) * a] as [number, number], fi: i, ms: Math.round(prev.timestampMs + (cur.timestampMs - prev.timestampMs) * a) };
  });
  return Array.from({ length: count }, (_, k) => {
    const t0 = k / count, t1 = (k + 1) / count, b0 = bounds[k]!, b1 = bounds[k + 1]!;
    const path: [number, number][] = [b0.c];
    for (let i = 1; i < n - 1; i += 1) {
      const pt = normT[i]!;
      if (pt < t1 && (pt > t0 || (pt === t0 && i > b0.fi))) path.push([points[i]!.gcjLng, points[i]!.gcjLat]);
    }
    path.push(b1.c);
    return { index: k, path, strokeColor: interpColor(stops, count > 1 ? k / (count - 1) : 0), startMs: b0.ms, endMs: b1.ms };
  });
}

function styleSeg(
  s: TrackSegment,
  index: number,
  legIndex: number,
  legCount: number,
  strokeWeight: number,
  strokeOpacity: number,
  strokeStyle: "solid" | "dashed",
  solid: boolean,
  strokeColor: string,
  outlineColor: string,
  zBase: number,
  extra?: Pick<TrackSegment, "strokeDasharray" | "confidence" | "confidenceScore" | "isOutline" | "borderWeight" | "showDir">,
): TrackSegment {
  return {
    ...s,
    index,
    legIndex,
    legCount,
    strokeColor,
    strokeWeight,
    strokeOpacity,
    strokeStyle,
    showDir: extra?.showDir ?? solid,
    isOutline: extra?.isOutline ?? solid,
    outlineColor,
    borderWeight: extra?.borderWeight ?? (solid ? 1.5 : 0),
    zIndex: zBase + index,
    ...(extra?.strokeDasharray ? { strokeDasharray: extra.strokeDasharray } : {}),
    ...(extra?.confidence !== undefined ? { confidence: extra.confidence } : {}),
    ...(extra?.confidenceScore !== undefined ? { confidenceScore: extra.confidenceScore } : {}),
  };
}

function summarizeSpanConfidence(
  points: HistoryTrackPoint[],
  startMs: number,
  endMs: number,
): { confidence?: "high" | "inferred" | "gap"; confidenceScore?: number } {
  const weights: Record<"high" | "inferred" | "gap", number> = { high: 0, inferred: 0, gap: 0 };
  let scoreSum = 0;
  let scoreWeight = 0;
  let hasConf = false;
  let lastIdx = 0;
  for (let i = 0; i < points.length; i += 1) {
    if (points[i]!.timestampMs <= startMs) {
      lastIdx = i;
    } else {
      break;
    }
  }
  let endIdx = lastIdx;
  while (endIdx + 1 < points.length && points[endIdx]!.timestampMs < endMs) {
    endIdx += 1;
  }
  for (let i = lastIdx; i < endIdx; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (b.timestampMs <= startMs || a.timestampMs >= endMs) {
      continue;
    }
    const overlap = Math.max(0, Math.min(endMs, b.timestampMs) - Math.max(startMs, a.timestampMs));
    const span = Math.max(1, b.timestampMs - a.timestampMs);
    const w = Math.max(1e-3, ptDist(a, b) * (overlap / span));
    if (a.confidence) {
      weights[a.confidence] += w;
      hasConf = true;
    } else if (b.confidence) {
      weights[b.confidence] += w;
      hasConf = true;
    }
    const sa = isFin(a.confidenceScore) ? a.confidenceScore : null;
    const sb = isFin(b.confidenceScore) ? b.confidenceScore : null;
    if (sa !== null || sb !== null) {
      const sVal = sa !== null && sb !== null ? (sa + sb) * 0.5 : (sa ?? sb)!;
      scoreSum += w * clamp(sVal, 0, 1);
      scoreWeight += w;
    }
  }
  const confidenceScore = scoreWeight > 0 ? scoreSum / scoreWeight : undefined;
  let confidence: "high" | "inferred" | "gap" | undefined;
  if (hasConf) {
    if (weights.gap >= weights.high && weights.gap >= weights.inferred && weights.gap > 0) {
      confidence = "gap";
    } else if (weights.inferred > weights.high) {
      confidence = "inferred";
    } else {
      confidence = "high";
    }
  }
  return { confidence, confidenceScore };
}

/** Computes distance-weighted confidence percentages across legs with confidence scores. */
export function computeTrackConfidenceSummary(legs: HistoryTripLeg[]): TrackConfidenceSummary | null {
  let totalWeight = 0;
  let scoredWeight = 0;
  let scoreSum = 0;
  let verifiedWeight = 0;
  let simulatedWeight = 0;
  for (const leg of legs) {
    const pts = leg.points;
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const d = ptDist(a, b);
      if (d <= 0) {
        continue;
      }
      totalWeight += d;
      const sa = isFin(a.confidenceScore) ? a.confidenceScore : null;
      const sb = isFin(b.confidenceScore) ? b.confidenceScore : null;
      if (sa !== null || sb !== null) {
        const val = sa !== null && sb !== null ? (sa + sb) * 0.5 : (sa ?? sb)!;
        scoreSum += d * clamp(val, 0, 1);
        scoredWeight += d;
      }
      const conf = a.confidence ?? b.confidence;
      if (conf === "high") {
        verifiedWeight += d;
      } else {
        simulatedWeight += d;
      }
    }
  }
  if (scoredWeight <= 0 || totalWeight <= 0) {
    return null;
  }
  const verifiedPct = Math.round(clamp(verifiedWeight / totalWeight, 0, 1) * 100);
  const simulatedPct = simulatedWeight > 0 ? Math.max(0, 100 - verifiedPct) : 0;
  return {
    overallPct: Math.round(clamp(scoreSum / scoredWeight, 0, 1) * 100),
    verifiedPct,
    simulatedPct,
    historyAssisted: legs.some((l) => Boolean(l.historyAssisted)),
  };
}

/** Divides a track into 16 to 24 adjacent color segments by spatial distance. */
export function buildGradientSegments(points: HistoryTrackPoint[], options: BuildGradientSegmentsOptions = {}): TrackSegment[] {
  if (points.length < 2) {
    return [];
  }
  const isDark = options.isDark ?? true;
  const count = Math.max(options.minSegments ?? 16, Math.min(options.maxSegments ?? 24, points.length - 1));
  const outlineColor = isDark ? DARK_OUTLINE : LIGHT_OUTLINE;
  return sliceGradient(points, count, isDark ? DARK_STOPS : LIGHT_STOPS).map((seg) =>
    styleSeg(seg, seg.index, 0, 1, 5, 0.86, "solid", true, seg.strokeColor, outlineColor, 55),
  );
}

function allocateLegSegments(legs: HistoryTripLeg[], minTotal: number, maxTotal: number): number[] {
  const m = legs.length;
  if (m === 0) {
    return [];
  }
  if (m === 1) {
    return [Math.max(minTotal, Math.min(maxTotal, legs[0]!.points.length - 1))];
  }
  const target = Math.max(m, Math.min(maxTotal, Math.max(minTotal, m * 2)));
  const minEach = target >= m * 2 ? 2 : 1;
  const counts: number[] = legs.map(() => minEach);
  const rem = Math.max(0, target - minEach * m);
  if (rem === 0) {
    return counts;
  }
  const totalDist = legs.reduce((s, l) => s + Math.max(1, l.distanceMeters), 0);
  const shares = legs.map((l, i) => {
    const exact = (Math.max(1, l.distanceMeters) / totalDist) * rem;
    const base = Math.floor(exact);
    return { i, base, frac: exact - base };
  });
  let used = 0;
  for (const s of shares) {
    counts[s.i] = counts[s.i]! + s.base;
    used += s.base;
  }
  shares.sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < rem - used; k += 1) {
    const idx = shares[k % shares.length]!.i;
    counts[idx] = counts[idx]! + 1;
  }
  return counts;
}

/** Builds bounded track segments across trip legs with focus and dark-mode hierarchy. */
export function buildLegTrackSegments(
  legs: HistoryTripLeg[],
  options: BuildLegTrackSegmentsOptions = {},
): TrackSegment[] {
  if (legs.length === 0) {
    return [];
  }
  const isDark = options.isDark ?? true;
  const stops = isDark ? DARK_STOPS : LIGHT_STOPS;
  const mutedColor = isDark ? DARK_MUTED : LIGHT_MUTED;
  const outlineColor = isDark ? DARK_OUTLINE : LIGHT_OUTLINE;
  const activeTs = options.activeTimestampMs ?? null;
  const { primaryIdx: primaryLegIndex, dimOthers } = resolvePrimaryLegIndex(legs, options.focusedLegIndex, activeTs);
  const counts = allocateLegSegments(legs, options.minSegments ?? 16, options.maxSegments ?? 24);
  const out: TrackSegment[] = [];
  let segIndex = 0;

  for (let li = 0; li < legs.length; li += 1) {
    const leg = legs[li]!;
    if (leg.points.length < 2) {
      continue;
    }
    const isPrimary = li === primaryLegIndex;
    const gaps = findBlackoutGaps(leg.anchors ?? leg.points);
    const rawSegs = sliceGradient(leg.points, counts[li]!, stops);
    for (const s of rawSegs) {
      const idx = segIndex++;
      const isGap = isSpanInBlackoutGap(s.startMs, s.endMs, leg.points, gaps);
      const spanConf = summarizeSpanConfidence(leg.points, s.startMs, s.endMs);
      const segConf = isGap ? "gap" : spanConf.confidence;
      const upcoming = isPrimary && activeTs !== null && s.startMs > activeTs;
      const inferredPrimary = isPrimary && !upcoming && !isGap && segConf === "inferred";
      const sim = isPrimary && !upcoming && (isGap || inferredPrimary);
      const solid = isPrimary && !upcoming && !sim;
      out.push(
        styleSeg(
          s,
          idx,
          leg.index,
          legs.length,
          isPrimary ? (upcoming ? 3.8 : sim ? 4.4 : 5) : dimOthers ? 3 : 3.2,
          isPrimary
            ? upcoming
              ? 0.32
              : isGap
                ? 0.48
                : inferredPrimary
                  ? 0.58
                  : activeTs !== null
                    ? 0.9
                    : 0.86
            : dimOthers
              ? 0.15
              : 0.4,
          "solid",
          solid,
          isPrimary ? s.strokeColor : mutedColor,
          outlineColor,
          isPrimary ? (upcoming ? 45 : 55) : dimOthers ? 25 : 30,
          sim
            ? {
                isOutline: false,
                borderWeight: 0,
                showDir: false,
                confidence: segConf,
                confidenceScore: spanConf.confidenceScore,
              }
            : {
                confidence: segConf,
                confidenceScore: spanConf.confidenceScore,
              },
        ),
      );
    }
  }
  return out;
}

/** Builds a playback progress schedule weighted by moving distance with capped stationary pauses. */
export function buildPlaybackSchedule(points: HistoryTrackPoint[]): PlaybackSchedule {
  const n = points.length;
  if (n === 0) {
    return { cumProgress: [], totalDistanceMeters: 0 };
  }
  if (n === 1) {
    return { cumProgress: [0], totalDistanceMeters: 0 };
  }

  const stepCount = n - 1;
  const dist: number[] = new Array<number>(stepCount);
  const dt: number[] = new Array<number>(stepCount);
  let totalMovingMeters = 0;
  let rawTotalMeters = 0;
  let totalSpanMs = 0;

  const isDwell = (d: number, ms: number) =>
    d < STATIONARY_STEP_METERS
    && (ms >= 60_000 || (d < 0.5 && ms >= 5_000) || (ms >= 10_000 && d * 1000 < ms * 0.35));

  for (let i = 0; i < stepCount; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const stepDist = ptDist(a, b);
    const stepDt = Math.max(0, b.timestampMs - a.timestampMs);
    dist[i] = stepDist;
    dt[i] = stepDt;
    rawTotalMeters += stepDist;
    totalSpanMs += stepDt;
    if (!isDwell(stepDist, stepDt)) {
      totalMovingMeters += stepDist;
    }
  }

  const weights: number[] = new Array<number>(stepCount).fill(0);
  if (totalMovingMeters < STATIONARY_STEP_METERS) {
    for (let i = 0; i < stepCount; i += 1) {
      weights[i] = rawTotalMeters > 1 ? dist[i]! : totalSpanMs > 0 ? dt[i]! : 1;
    }
  } else {
    let k = 0;
    while (k < stepCount) {
      if (!isDwell(dist[k]!, dt[k]!)) {
        weights[k] = dist[k]!;
        k += 1;
        continue;
      }
      const runStart = k;
      let runDtMs = 0;
      while (k < stepCount && isDwell(dist[k]!, dt[k]!)) {
        runDtMs += dt[k]!;
        k += 1;
      }
      const runEnd = k - 1;
      const runLen = runEnd - runStart + 1;
      const runCapWeight =
        totalMovingMeters * MAX_DWELL_WEIGHT_RATIO * Math.min(1, Math.max(0.1, runDtMs / DWELL_FULL_PAUSE_MS));
      for (let j = runStart; j <= runEnd; j += 1) {
        weights[j] = runDtMs > 0 ? runCapWeight * (dt[j]! / runDtMs) : runCapWeight / runLen;
      }
    }
  }

  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const cumProgress: number[] = [0];
  let acc = 0;
  for (let i = 0; i < stepCount; i += 1) {
    acc += weights[i]!;
    cumProgress.push(totalWeight > 0 ? Math.min(1, acc / totalWeight) : (i + 1) / stepCount);
  }
  cumProgress[cumProgress.length - 1] = 1;
  return {
    cumProgress,
    totalDistanceMeters: totalMovingMeters >= STATIONARY_STEP_METERS ? totalMovingMeters : rawTotalMeters,
  };
}

function mkSample(
  p: HistoryTrackPoint,
  ts = p.timestampMs,
  gcjLng = p.gcjLng,
  gcjLat = p.gcjLat,
  confidence = p.confidence,
  confidenceScore = p.confidenceScore,
): PlaybackSample {
  return {
    timestampMs: ts,
    gcjLng,
    gcjLat,
    state: p.state,
    zoneId: p.zoneId,
    zoneLabel: p.zoneLabel,
    ...(confidence !== undefined ? { confidence } : {}),
    ...(confidenceScore !== undefined ? { confidenceScore } : {}),
  };
}

function bsearch(len: number, target: number, at: (i: number) => number): number {
  let lo = 0;
  let hi = len - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (at(mid) <= target) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

const schedOf = (pts: HistoryTrackPoint[], s?: PlaybackSchedule) => (s && s.cumProgress.length === pts.length ? s : buildPlaybackSchedule(pts));
const spanAt = (len: number, target: number, at: (i: number) => number): [number, number] => {
  const lo = bsearch(len, target, at);
  const a = at(lo);
  const d = at(lo + 1) - a;
  return [lo, d > 0 ? (target - a) / d : 0];
};
const lerpPt = (l: HistoryTrackPoint, r: HistoryTrackPoint, f: number, ts = Math.round(l.timestampMs + (r.timestampMs - l.timestampMs) * f), base = l): PlaybackSample => {
  const score =
    isFin(l.confidenceScore) && isFin(r.confidenceScore)
      ? l.confidenceScore + (r.confidenceScore - l.confidenceScore) * f
      : base.confidenceScore;
  return mkSample(base, ts, l.gcjLng + (r.gcjLng - l.gcjLng) * f, l.gcjLat + (r.gcjLat - l.gcjLat) * f, base.confidence, score);
};

/** Finds and linearly interpolates a track sample for normalized playback progress in [0, 1]. */
export function interpolateTrackAtProgress(points: HistoryTrackPoint[], progress: number, schedule?: PlaybackSchedule): PlaybackSample | null {
  if (!points.length) return null;
  const c = clamp(progress, 0, 1);
  if (points.length === 1 || c <= 0) return mkSample(points[0]!);
  if (c >= 1) return mkSample(points[points.length - 1]!);
  const sched = schedOf(points, schedule);
  const [lo, f] = spanAt(points.length, c, (i) => sched.cumProgress[i]!);
  return lerpPt(points[lo]!, points[lo + 1]!, f, undefined, f >= 1 ? points[lo + 1]! : points[lo]!);
}

/** Maps a Unix millisecond timestamp to normalized progress in [0, 1] on the playback schedule. */
export function progressForTimestamp(points: HistoryTrackPoint[], timestampMs: number, schedule?: PlaybackSchedule): number {
  if (points.length <= 1 || timestampMs <= points[0]!.timestampMs) return 0;
  if (timestampMs >= points[points.length - 1]!.timestampMs) return 1;
  const sched = schedOf(points, schedule);
  const [lo, f] = spanAt(points.length, timestampMs, (i) => points[i]!.timestampMs);
  return sched.cumProgress[lo]! + (sched.cumProgress[lo + 1]! - sched.cumProgress[lo]!) * f;
}

/** Finds and linearly interpolates a track sample for the specified timestamp. */
export function interpolateTrackAtTime(points: HistoryTrackPoint[], timestampMs: number): PlaybackSample | null {
  if (!points.length) return null;
  if (points.length === 1 || timestampMs <= points[0]!.timestampMs) return mkSample(points[0]!, points[0]!.timestampMs);
  const last = points[points.length - 1]!;
  if (timestampMs >= last.timestampMs) return mkSample(last, last.timestampMs);
  const [lo, f] = spanAt(points.length, timestampMs, (i) => points[i]!.timestampMs);
  return lerpPt(points[lo]!, points[lo + 1]!, f, timestampMs);
}

/** Formats a Unix millisecond timestamp as 24-hour HH:MM local time. */
export function formatTimeHm(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "";
  }
  const d = new Date(timestampMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Formats a millisecond interval in short Simplified Chinese units. */
export function formatDurationZh(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return "0分钟";
  }
  const mins = Math.floor(durationMs / 60_000);
  if (mins < 1) {
    return "<1分钟";
  }
  if (mins < 60) {
    return `${mins}分钟`;
  }
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) {
    return remM > 0 ? `${hrs}小时${remM}分钟` : `${hrs}小时`;
  }
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH > 0 ? `${days}天${remH}小时` : `${days}天`;
}

function entryToTrackPoint(
  entry: NormalizedHistoryEntry,
  entity: ParsedMapEntity,
  zones: ParsedMapEntity[],
): HistoryTrackPoint | null {
  const raw = validCoords(entry.attributes);
  if (!raw) {
    return null;
  }
  const [rawLng, rawLat] = raw;
  const [gcjLng, gcjLat] = toGcj02(rawLng, rawLat, entity.coordType);
  const [wgsLng, wgsLat] = toWgs84(rawLng, rawLat, entity.coordType);
  const place = resolvePlace(entry.state, [gcjLng, gcjLat], zones);
  const motion = extractMotionAttrs(entry.attributes);
  return {
    timestampMs: entry.timestampMs,
    rawLng,
    rawLat,
    gcjLng,
    gcjLat,
    wgsLng,
    wgsLat,
    gpsAccuracy: isFin(entry.attributes.gps_accuracy) ? entry.attributes.gps_accuracy : null,
    state: entry.state,
    zoneId: place.zoneId,
    zoneLabel: place.zoneLabel,
    courseDeg: motion.courseDeg,
    speedMps: motion.speedMps,
  };
}

/** Restores an in-progress trip origin from prior entity entries without extra WS calls. */
export function extendInProgressOrigin(params: ExtendInProgressOriginParams): EntityHistoryResult | null {
  const {
    base,
    priorEntityEntries,
    entity,
    zones,
    isDark = true,
    entityNames,
    maxLookbackMs = ORIGIN_LOOKBACK_MS,
  } = params;
  if (base.points.length < 2 || priorEntityEntries.length === 0 || entity.domain === "zone") {
    return null;
  }
  const windowStartMs = base.fetchedAtMs - base.hours * MS_PER_HOUR;
  const firstPt = base.points[0]!;
  if (firstPt.zoneId !== null || firstPt.timestampMs - windowStartMs > ORIGIN_MAX_GAP_MS) {
    return null;
  }
  let headEnd = 0;
  while (headEnd + 1 < base.points.length && sameDwell(firstPt, base.points[headEnd + 1]!)) {
    headEnd += 1;
  }
  if (headEnd > 0 && base.points[headEnd]!.timestampMs - firstPt.timestampMs >= DWELL_CLUSTER_MS) {
    return null;
  }
  const lookbackStartMs = windowStartMs - maxLookbackMs;
  const priorPts: HistoryTrackPoint[] = [];
  for (const entry of priorEntityEntries) {
    if (entry.timestampMs >= lookbackStartMs && entry.timestampMs < firstPt.timestampMs) {
      const pt = entryToTrackPoint(entry, entity, zones);
      if (pt) priorPts.push(pt);
    }
  }
  if (priorPts.length === 0) {
    return null;
  }
  priorPts.sort((a, b) => a.timestampMs - b.timestampMs);

  const prefixRev: HistoryTrackPoint[] = [];
  let nextAfter = firstPt;
  for (let k = priorPts.length - 1; k >= 0; k -= 1) {
    const cand = priorPts[k]!;
    if (nextAfter.timestampMs - cand.timestampMs > ORIGIN_MAX_GAP_MS) {
      break;
    }
    if (ptDist(cand, nextAfter) < 1 && cand.zoneId === nextAfter.zoneId && cand.timestampMs === nextAfter.timestampMs) {
      continue;
    }
    prefixRev.push(cand);
    nextAfter = cand;
    if (cand.zoneId !== null) {
      for (let j = k - 1; j >= 0; j -= 1) {
        const prev = priorPts[j]!;
        if (cand.timestampMs - prev.timestampMs > ORIGIN_DWELL_TAIL_MS || prev.zoneId !== cand.zoneId || !sameDwell(prev, cand)) {
          break;
        }
        prefixRev.push(prev);
      }
      break;
    }
    if (
      prefixRev.length >= 2
      && prefixRev.some((later) => later !== cand && later.timestampMs - cand.timestampMs >= DWELL_CLUSTER_MS && ptDist(cand, later) <= DWELL_RADIUS_M)
    ) {
      break;
    }
  }
  if (prefixRev.length === 0) {
    return null;
  }
  const cleaned = cleanTrackPoints([...prefixRev.reverse(), ...base.points]);
  const legs = splitTrackIntoLegs(cleaned);
  if (legs.length === 0 || legs[0]!.startMs >= firstPt.timestampMs) {
    return null;
  }
  const resolvedNames = entityNames ?? base.entityNames;
  let zoneActivity = base.zoneActivity;
  if (base.entries) {
    const actStartMs = legs[0]!.startMs - 60_000;
    const seen = new Set<string>();
    const merged: NormalizedHistoryEntry[] = [];
    for (const e of base.entries) {
      seen.add(`${e.timestampMs}|${e.state}`);
      merged.push(e);
    }
    for (const e of priorEntityEntries) {
      if (e.timestampMs >= actStartMs && e.timestampMs < firstPt.timestampMs && !seen.has(`${e.timestampMs}|${e.state}`)) {
        seen.add(`${e.timestampMs}|${e.state}`);
        merged.push(e);
      }
    }
    zoneActivity = compressZoneActivity({
      entity,
      entries: merged,
      zones,
      nowMs: base.fetchedAtMs,
      entityNames: resolvedNames,
    });
  }
  return {
    ...base,
    points: cleaned,
    legs,
    segments: buildLegTrackSegments(legs, { isDark }),
    zoneActivity,
    entityNames: resolvedNames,
  };
}

/** Gets entity history through Home Assistant WebSocket and changes tracks locally. */
export async function fetchEntityHistory(params: FetchEntityHistoryParams): Promise<EntityHistoryResult> {
  const { hass, entity, zones, hoursToShow, nowMs, isDark = true, entityNames } = params;
  const resolvedNow = nowMs ?? Date.now();
  const hours = Math.max(0, hoursToShow);

  if (hoursToShow <= 0 || !hass?.callWS) {
    return { entityId: entity.entityId, hours, disabled: hoursToShow <= 0, points: [], legs: [], segments: [], zoneActivity: [], fetchedAtMs: resolvedNow };
  }

  const response = await hass.callWS<unknown>({
    type: "history/history_during_period",
    start_time: new Date(resolvedNow - hours * MS_PER_HOUR).toISOString(),
    end_time: new Date(resolvedNow).toISOString(),
    entity_ids: [entity.entityId],
    minimal_response: false,
    no_attributes: false,
    significant_changes_only: false,
  });

  const rawList: unknown[] = isPlainObject(response)
    ? Array.isArray(response[entity.entityId])
      ? (response[entity.entityId] as unknown[])
      : []
    : Array.isArray(response)
      ? Array.isArray(response[0])
        ? (response[0] as unknown[])
        : response
      : [];

  const entries = normalizeHistoryEntries(rawList);
  const points: HistoryTrackPoint[] = [];
  if (entity.domain !== "zone") {
    for (const entry of entries) {
      const pt = entryToTrackPoint(entry, entity, zones);
      if (pt) points.push(pt);
    }
  }

  if (
    entity.domain !== "zone"
    && entity.hasLocation
    && entity.gcjLng !== null
    && entity.gcjLat !== null
    && entity.wgsLng !== null
    && entity.wgsLat !== null
    && points.length > 0
  ) {
    const lastPt = points[points.length - 1]!;
    const parsedLu = Date.parse(entity.lastUpdated);
    const liveTs = Number.isFinite(parsedLu) ? Math.min(resolvedNow, parsedLu) : resolvedNow;
    const rawLng = entity.coordType === "gcj02" ? entity.gcjLng : entity.wgsLng;
    const rawLat = entity.coordType === "gcj02" ? entity.gcjLat : entity.wgsLat;
    const place = resolvePlace(entity.state, [entity.gcjLng, entity.gcjLat], zones);
    const livePt: HistoryTrackPoint = {
      timestampMs: Math.max(lastPt.timestampMs + 1000, liveTs),
      rawLng,
      rawLat,
      gcjLng: entity.gcjLng,
      gcjLat: entity.gcjLat,
      wgsLng: entity.wgsLng,
      wgsLat: entity.wgsLat,
      gpsAccuracy: entity.gpsAccuracy,
      state: entity.state,
      zoneId: place.zoneId,
      zoneLabel: place.zoneLabel,
    };
    if (liveTs >= lastPt.timestampMs - 5_000 && sameDwell(lastPt, livePt) && ptDist(lastPt, livePt) >= 12) {
      points.push(livePt);
    }
  }

  const names: Record<string, string> = { ...entityNames };
  if (hass.states) {
    for (const [id, raw] of Object.entries(hass.states)) {
      if (!names[id] && typeof raw.attributes?.friendly_name === "string" && raw.attributes.friendly_name.trim()) {
        names[id] = raw.attributes.friendly_name.trim();
      }
    }
  }

  const cleaned = cleanTrackPoints(points);
  const legs = splitTrackIntoLegs(cleaned);
  return {
    entityId: entity.entityId,
    hours,
    disabled: false,
    points: cleaned,
    legs,
    segments: legs.length > 0 ? buildLegTrackSegments(legs, { isDark }) : [],
    zoneActivity: compressZoneActivity({ entity, entries, zones, nowMs: resolvedNow, entityNames: names }),
    fetchedAtMs: resolvedNow,
    entries,
    entityNames: names,
  };
}
