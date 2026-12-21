import { haversineDistanceMeters, toGcj02, toWgs84 } from "../geo/coord-transform";
import type { CoordType, HomeAssistant } from "../types/config";
import type { ParsedMapEntity } from "./entities";

export interface HistoryTrackPoint {
  timestampMs: number;
  rawLng: number;
  rawLat: number;
  gcjLng: number;
  gcjLat: number;
  wgsLng: number;
  wgsLat: number;
  state: string;
  zoneId: string | null;
  zoneLabel: string | null;
}

export interface TrackSegment {
  index: number;
  path: [number, number][];
  strokeColor: string;
  startMs: number;
  endMs: number;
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
  segments: TrackSegment[];
  zoneActivity: ZoneActivityItem[];
  fetchedAtMs: number;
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

interface ResolvedPlace {
  placeKey: string;
  zoneId: string | null;
  zoneLabel: string | null;
  label: string;
  zoneColor: string;
  zoneGcjLng: number | null;
  zoneGcjLat: number | null;
}

const DARK_STOPS = ["#67e8f9", "#03a9f4", "#6366f1"] as const;
const LIGHT_STOPS = ["#06b6d4", "#0284c7", "#4f46e5"] as const;
const AWAY_COLOR = "#64748b";
const HOME_COLOR = "#03a9f4";
const MS_PER_HOUR = 3_600_000;
const STATIONARY_STEP_METERS = 20;
const MAX_DWELL_WEIGHT_RATIO = 0.04;
const DWELL_FULL_PAUSE_MS = 30 * 60_000;

function isRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseTs(raw: Record<string, unknown>): number | null {
  if (typeof raw.lu === "number" && Number.isFinite(raw.lu)) {
    return Math.round(raw.lu * 1000);
  }
  if (typeof raw.lc === "number" && Number.isFinite(raw.lc)) {
    return Math.round(raw.lc * 1000);
  }
  const iso =
    typeof raw.last_updated === "string" && raw.last_updated
      ? raw.last_updated
      : typeof raw.last_changed === "string" && raw.last_changed
        ? raw.last_changed
        : "";
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  const num = typeof raw.last_updated === "number" ? raw.last_updated : raw.last_changed;
  return typeof num === "number" && Number.isFinite(num) ? num : null;
}

/** Normalizes compressed and full Home Assistant history entries in ascending time sequence. */
export function normalizeHistoryEntries(rawEntries: unknown[]): NormalizedHistoryEntry[] {
  const out: NormalizedHistoryEntry[] = [];
  for (const item of rawEntries) {
    if (!isRec(item)) {
      continue;
    }
    const timestampMs = parseTs(item);
    if (timestampMs === null || !Number.isFinite(timestampMs)) {
      continue;
    }
    out.push({
      timestampMs,
      state: typeof item.s === "string" ? item.s : typeof item.state === "string" ? item.state : "",
      attributes: isRec(item.a) ? item.a : isRec(item.attributes) ? item.attributes : {},
    });
  }
  return out.sort((a, b) => a.timestampMs - b.timestampMs);
}

function validCoords(attrs: Record<string, unknown>): [number, number] | null {
  const lat = attrs.latitude;
  const lng = attrs.longitude;
  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return null;
  }
  return [lng, lat];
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

function statePlace(placeKey: string, label: string, zoneColor = AWAY_COLOR, zoneLabel: string | null = null): ResolvedPlace {
  return { placeKey, zoneId: null, zoneLabel, label, zoneColor, zoneGcjLng: null, zoneGcjLat: null };
}

function resolvePlace(state: string, gcj: [number, number] | null, zones: ParsedMapEntity[]): ResolvedPlace {
  const trimmed = state.trim();
  const lower = trimmed.toLowerCase();
  const special = lower === "home" || lower === "not_home" || lower === "unavailable" || lower === "unknown";

  if (trimmed && !special) {
    const byState = zones.find((z) => {
      const slug = z.entityId.startsWith("zone.") ? z.entityId.slice(5).toLowerCase() : z.entityId.toLowerCase();
      return (
        z.displayName.toLowerCase() === lower ||
        z.rawName.toLowerCase() === lower ||
        z.entityId.toLowerCase() === lower ||
        slug === lower
      );
    });
    if (byState) {
      return zonePlace(byState);
    }
  }

  if (trimmed === "home") {
    const home = zones.find((z) => z.entityId === "zone.home");
    return home ? zonePlace(home) : statePlace("state:home", "家", HOME_COLOR, "家");
  }

  if (gcj) {
    let best: ParsedMapEntity | null = null;
    for (const z of zones) {
      if (!z.hasLocation || z.gcjLng === null || z.gcjLat === null) {
        continue;
      }
      if (haversineDistanceMeters(gcj[0], gcj[1], z.gcjLng, z.gcjLat) <= z.radius) {
        if (!best || z.radius < best.radius || (z.radius === best.radius && z.entityId === "zone.home")) {
          best = z;
        }
      }
    }
    if (best) {
      return zonePlace(best);
    }
  }

  if (trimmed === "not_home") {
    return statePlace("state:not_home", "离家");
  }
  if (trimmed === "unavailable") {
    return statePlace("state:unavailable", "不可用");
  }
  if (trimmed === "unknown" || !trimmed) {
    return statePlace("state:unknown", "未知");
  }
  return statePlace(`state:${trimmed}`, trimmed);
}

function buildActivityItems<T extends { startMs: number; lastMs: number }>(
  groups: T[],
  nowMs: number | undefined,
  mapItem: (group: T, endMs: number, durationMs: number, isCurrent: boolean) => ZoneActivityItem,
): ZoneActivityItem[] {
  return groups
    .map((g, i) => {
      const next = groups[i + 1];
      const isCurrent = i === groups.length - 1;
      const endMs = next ? next.startMs : Math.max(g.lastMs, nowMs ?? g.lastMs);
      return mapItem(g, endMs, Math.max(0, endMs - g.startMs), isCurrent);
    })
    .reverse();
}

function compressZoneEntity(
  entity: ParsedMapEntity,
  entries: NormalizedHistoryEntry[],
  nowMs?: number,
  entityNames?: Record<string, string>,
): ZoneActivityItem[] {
  const groups: Array<{ k: string; label: string; startMs: number; lastMs: number }> = [];
  for (const entry of entries) {
    let snap: { k: string; label: string } | null = null;
    const persons = entry.attributes.persons;
    if (Array.isArray(persons)) {
      const ids = [...new Set(persons.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))].sort();
      snap =
        ids.length === 0
          ? { k: "persons:", label: "此地无人" }
          : {
              k: `persons:${ids.join(",")}`,
              label: `${ids.length} 人（${ids.map((id) => entityNames?.[id] || (id.startsWith("person.") ? id.slice(7) : id)).join("、")}）`,
            };
    } else {
      const t = entry.state.trim();
      const cnt = Number(t);
      if (t && t !== "unavailable" && t !== "unknown" && Number.isFinite(cnt) && cnt >= 0) {
        const r = Math.round(cnt);
        snap = { k: `count:${r}`, label: r === 0 ? "此地无人" : `${r} 人` };
      }
    }
    if (!snap) {
      continue;
    }
    const last = groups[groups.length - 1];
    if (last && last.k === snap.k) {
      last.lastMs = entry.timestampMs;
    } else {
      groups.push({ k: snap.k, label: snap.label, startMs: entry.timestampMs, lastMs: entry.timestampMs });
    }
  }

  return buildActivityItems(groups, nowMs, (g, endMs, durationMs, isCurrent) => ({
    key: `${entity.entityId}:${g.k}:${g.startMs}`,
    zoneId: entity.entityId,
    label: g.label,
    zoneColor: entity.zoneColor,
    startMs: g.startMs,
    endMs,
    durationMs,
    isCurrent,
    gcjLng: entity.gcjLng,
    gcjLat: entity.gcjLat,
  }));
}

function compressTracker(
  coordType: CoordType,
  entries: NormalizedHistoryEntry[],
  zones: ParsedMapEntity[],
  nowMs?: number,
): ZoneActivityItem[] {
  const groups: Array<{ place: ResolvedPlace; startMs: number; lastMs: number; lng: number | null; lat: number | null }> = [];
  for (const entry of entries) {
    const raw = validCoords(entry.attributes);
    const gcj = raw ? toGcj02(raw[0], raw[1], coordType) : null;
    if (!gcj && (entry.state === "unavailable" || entry.state === "unknown" || entry.state === "")) {
      continue;
    }
    const place = resolvePlace(entry.state, gcj, zones);
    const lng = gcj ? gcj[0] : place.zoneGcjLng;
    const lat = gcj ? gcj[1] : place.zoneGcjLat;
    const last = groups[groups.length - 1];
    if (last && last.place.placeKey === place.placeKey) {
      last.lastMs = entry.timestampMs;
      if (last.lng === null && lng !== null) {
        last.lng = lng;
        last.lat = lat;
      }
    } else {
      groups.push({ place, startMs: entry.timestampMs, lastMs: entry.timestampMs, lng, lat });
    }
  }

  return buildActivityItems(groups, nowMs, (g, endMs, durationMs, isCurrent) => ({
    key: `${g.place.placeKey}:${g.startMs}`,
    zoneId: g.place.zoneId,
    label: g.place.label,
    zoneColor: g.place.zoneColor,
    startMs: g.startMs,
    endMs,
    durationMs,
    isCurrent,
    gcjLng: g.lng ?? g.place.zoneGcjLng,
    gcjLat: g.lat ?? g.place.zoneGcjLat,
  }));
}

/** Merges adjacent history entries with the same location or occupancy state, newest first. */
export function compressZoneActivity(params: CompressZoneActivityParams): ZoneActivityItem[] {
  const sorted = [...params.entries].sort((a, b) => a.timestampMs - b.timestampMs);
  return params.entity.domain === "zone"
    ? compressZoneEntity(params.entity, sorted, params.nowMs, params.entityNames)
    : compressTracker(params.entity.coordType, sorted, params.zones, params.nowMs);
}

function interpColor(stops: readonly [string, string, string], ratio: number): string {
  const t = Math.max(0, Math.min(1, ratio));
  const [a, b, f] = t <= 0.5 ? [stops[0], stops[1], t * 2] : [stops[1], stops[2], (t - 0.5) * 2];
  const p = (h: string) => Number.parseInt(h.slice(1), 16);
  const c1 = p(a);
  const c2 = p(b);
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${hex(((c1 >> 16) & 255) + (((c2 >> 16) & 255) - ((c1 >> 16) & 255)) * f)}${hex(((c1 >> 8) & 255) + (((c2 >> 8) & 255) - ((c1 >> 8) & 255)) * f)}${hex((c1 & 255) + ((c2 & 255) - (c1 & 255)) * f)}`;
}

function sampleAtT(
  points: HistoryTrackPoint[],
  normP: number[],
  t: number,
): { coord: [number, number]; firstIdx: number; ms: number } {
  const lastIdx = points.length - 1;
  if (t <= 0) {
    return { coord: [points[0]!.gcjLng, points[0]!.gcjLat], firstIdx: 0, ms: points[0]!.timestampMs };
  }
  if (t >= 1) {
    return {
      coord: [points[lastIdx]!.gcjLng, points[lastIdx]!.gcjLat],
      firstIdx: lastIdx,
      ms: points[lastIdx]!.timestampMs,
    };
  }
  let idx = 0;
  while (idx < lastIdx && normP[idx]! < t) {
    idx += 1;
  }
  const curT = normP[idx]!;
  const cur = points[idx]!;
  if (idx === 0 || curT === t) {
    return { coord: [cur.gcjLng, cur.gcjLat], firstIdx: idx, ms: cur.timestampMs };
  }
  const prev = points[idx - 1]!;
  const prevT = normP[idx - 1]!;
  const a = curT > prevT ? (t - prevT) / (curT - prevT) : 0;
  return {
    coord: [prev.gcjLng + (cur.gcjLng - prev.gcjLng) * a, prev.gcjLat + (cur.gcjLat - prev.gcjLat) * a],
    firstIdx: idx,
    ms: Math.round(prev.timestampMs + (cur.timestampMs - prev.timestampMs) * a),
  };
}

/** Divides a track into 16 to 24 adjacent color segments paced by spatial distance. */
export function buildGradientSegments(points: HistoryTrackPoint[], options: BuildGradientSegmentsOptions = {}): TrackSegment[] {
  if (points.length < 2) {
    return [];
  }
  const count = Math.max(options.minSegments ?? 16, Math.min(options.maxSegments ?? 24, points.length - 1));
  const stops = (options.isDark ?? true) ? DARK_STOPS : LIGHT_STOPS;
  const startMs = points[0]!.timestampMs;
  const endMs = points[points.length - 1]!.timestampMs;
  const spanMs = endMs - startMs;
  const cumDist: number[] = [0];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    cumDist.push(
      cumDist[i - 1]! + haversineDistanceMeters(prev.gcjLng, prev.gcjLat, cur.gcjLng, cur.gcjLat),
    );
  }
  const totalDist = cumDist[points.length - 1]!;
  const normT =
    totalDist > 1
      ? cumDist.map((d) => d / totalDist)
      : points.map((p, i) => (spanMs > 0 ? (p.timestampMs - startMs) / spanMs : i / (points.length - 1)));

  const bounds = Array.from({ length: count + 1 }, (_, k) => {
    const t = k / count;
    const s = sampleAtT(points, normT, t);
    return {
      coord: s.coord,
      firstIdx: s.firstIdx,
      ms: k === 0 ? startMs : k === count ? endMs : s.ms,
    };
  });

  const segments: TrackSegment[] = [];
  for (let k = 0; k < count; k += 1) {
    const t0 = k / count;
    const t1 = (k + 1) / count;
    const b0 = bounds[k]!;
    const b1 = bounds[k + 1]!;
    const path: [number, number][] = [[b0.coord[0], b0.coord[1]]];
    for (let i = 1; i < points.length - 1; i += 1) {
      const pt = normT[i]!;
      if ((pt > t0 && pt < t1) || (pt === t0 && i > b0.firstIdx && pt < t1)) {
        path.push([points[i]!.gcjLng, points[i]!.gcjLat]);
      }
    }
    path.push([b1.coord[0], b1.coord[1]]);
    segments.push({
      index: k,
      path,
      strokeColor: interpColor(stops, count > 1 ? k / (count - 1) : 0),
      startMs: b0.ms,
      endMs: b1.ms,
    });
  }
  return segments;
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

  for (let i = 0; i < stepCount; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const stepDist = haversineDistanceMeters(a.gcjLng, a.gcjLat, b.gcjLng, b.gcjLat);
    const stepDt = Math.max(0, b.timestampMs - a.timestampMs);
    dist[i] = stepDist;
    dt[i] = stepDt;
    rawTotalMeters += stepDist;
    totalSpanMs += stepDt;
    if (stepDist >= STATIONARY_STEP_METERS) {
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
      if (dist[k]! >= STATIONARY_STEP_METERS) {
        weights[k] = dist[k]!;
        k += 1;
        continue;
      }
      const runStart = k;
      let runDtMs = 0;
      while (k < stepCount && dist[k]! < STATIONARY_STEP_METERS) {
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

/** Finds and linearly interpolates a track sample for normalized playback progress in [0, 1]. */
export function interpolateTrackAtProgress(
  points: HistoryTrackPoint[],
  progress: number,
  schedule?: PlaybackSchedule,
): PlaybackSample | null {
  if (points.length === 0) {
    return null;
  }
  const toSample = (p: HistoryTrackPoint, ts = p.timestampMs, gcjLng = p.gcjLng, gcjLat = p.gcjLat): PlaybackSample => ({
    timestampMs: ts,
    gcjLng,
    gcjLat,
    state: p.state,
    zoneId: p.zoneId,
    zoneLabel: p.zoneLabel,
  });
  const first = points[0]!;
  const clamped = Math.max(0, Math.min(1, progress));
  if (points.length === 1 || clamped <= 0) {
    return toSample(first);
  }
  const last = points[points.length - 1]!;
  if (clamped >= 1) {
    return toSample(last);
  }
  const sched = schedule && schedule.cumProgress.length === points.length ? schedule : buildPlaybackSchedule(points);
  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (sched.cumProgress[mid]! <= clamped) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const pLo = sched.cumProgress[lo]!;
  const pHi = sched.cumProgress[hi]!;
  const span = pHi - pLo;
  const f = span > 0 ? (clamped - pLo) / span : 0;
  const l = points[lo]!;
  const r = points[hi]!;
  const base = f >= 1 ? r : l;
  return toSample(
    base,
    Math.round(l.timestampMs + (r.timestampMs - l.timestampMs) * f),
    l.gcjLng + (r.gcjLng - l.gcjLng) * f,
    l.gcjLat + (r.gcjLat - l.gcjLat) * f,
  );
}

/** Maps a Unix millisecond timestamp to normalized progress in [0, 1] on the playback schedule. */
export function progressForTimestamp(
  points: HistoryTrackPoint[],
  timestampMs: number,
  schedule?: PlaybackSchedule,
): number {
  if (points.length <= 1) {
    return 0;
  }
  const first = points[0]!;
  if (timestampMs <= first.timestampMs) {
    return 0;
  }
  const last = points[points.length - 1]!;
  if (timestampMs >= last.timestampMs) {
    return 1;
  }
  const sched = schedule && schedule.cumProgress.length === points.length ? schedule : buildPlaybackSchedule(points);
  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.timestampMs <= timestampMs) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const l = points[lo]!;
  const r = points[hi]!;
  const f = r.timestampMs > l.timestampMs ? (timestampMs - l.timestampMs) / (r.timestampMs - l.timestampMs) : 0;
  const pLo = sched.cumProgress[lo]!;
  const pHi = sched.cumProgress[hi]!;
  return pLo + (pHi - pLo) * f;
}

/** Finds and linearly interpolates a track sample for the specified timestamp. */
export function interpolateTrackAtTime(points: HistoryTrackPoint[], timestampMs: number): PlaybackSample | null {
  if (points.length === 0) {
    return null;
  }
  const toSample = (p: HistoryTrackPoint, ts: number, gcjLng = p.gcjLng, gcjLat = p.gcjLat): PlaybackSample => ({
    timestampMs: ts,
    gcjLng,
    gcjLat,
    state: p.state,
    zoneId: p.zoneId,
    zoneLabel: p.zoneLabel,
  });
  const first = points[0]!;
  if (points.length === 1 || timestampMs <= first.timestampMs) {
    return toSample(first, first.timestampMs);
  }
  const last = points[points.length - 1]!;
  if (timestampMs >= last.timestampMs) {
    return toSample(last, last.timestampMs);
  }
  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.timestampMs <= timestampMs) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const l = points[lo]!;
  const r = points[hi]!;
  const f = r.timestampMs > l.timestampMs ? (timestampMs - l.timestampMs) / (r.timestampMs - l.timestampMs) : 0;
  return toSample(l, timestampMs, l.gcjLng + (r.gcjLng - l.gcjLng) * f, l.gcjLat + (r.gcjLat - l.gcjLat) * f);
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

/** Gets entity history through Home Assistant WebSocket and changes tracks locally. */
export async function fetchEntityHistory(params: FetchEntityHistoryParams): Promise<EntityHistoryResult> {
  const { hass, entity, zones, hoursToShow, nowMs, isDark = true, entityNames } = params;
  const resolvedNow = nowMs ?? Date.now();
  const hours = Math.max(0, hoursToShow);

  if (hoursToShow <= 0 || !hass?.callWS) {
    return { entityId: entity.entityId, hours, disabled: hoursToShow <= 0, points: [], segments: [], zoneActivity: [], fetchedAtMs: resolvedNow };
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

  let rawList: unknown[] = [];
  if (isRec(response)) {
    if (Array.isArray(response[entity.entityId])) {
      rawList = response[entity.entityId] as unknown[];
    }
  } else if (Array.isArray(response)) {
    rawList = Array.isArray(response[0]) ? (response[0] as unknown[]) : response;
  }

  const entries = normalizeHistoryEntries(rawList);
  const points: HistoryTrackPoint[] = [];
  if (entity.domain !== "zone") {
    for (const entry of entries) {
      const raw = validCoords(entry.attributes);
      if (!raw) {
        continue;
      }
      const [rawLng, rawLat] = raw;
      const [gcjLng, gcjLat] = toGcj02(rawLng, rawLat, entity.coordType);
      const [wgsLng, wgsLat] = toWgs84(rawLng, rawLat, entity.coordType);
      const place = resolvePlace(entry.state, [gcjLng, gcjLat], zones);
      points.push({ timestampMs: entry.timestampMs, rawLng, rawLat, gcjLng, gcjLat, wgsLng, wgsLat, state: entry.state, zoneId: place.zoneId, zoneLabel: place.zoneLabel });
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

  return {
    entityId: entity.entityId,
    hours,
    disabled: false,
    points,
    segments: buildGradientSegments(points, { isDark }),
    zoneActivity: compressZoneActivity({ entity, entries, zones, nowMs: resolvedNow, entityNames: names }),
    fetchedAtMs: resolvedNow,
  };
}
