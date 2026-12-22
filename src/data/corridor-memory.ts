import { haversineDistanceMeters, toGcj02 } from "../geo/coord-transform";
import { extractMotionAttrs } from "../geo/kinematics";
import { planeScale } from "../geo/spline";
import type { CoordType, HomeAssistant } from "../types/config";
import type { ParsedMapEntity } from "./entities";
import { normalizeHistoryEntries, type NormalizedHistoryEntry } from "./history";

export interface CorridorSample {
  timestampMs: number;
  gcjLng: number;
  gcjLat: number;
  headingRad: number | null;
}

export interface EntityPriorContext {
  trackerEntries: NormalizedHistoryEntry[];
  historicalSamples: CorridorSample[];
  entityEntries?: NormalizedHistoryEntry[];
}

export interface CorridorMemoryCacheOptions {
  ttlMs?: number;
  defaultDays?: number;
  now?: () => number;
}

export interface GetPriorContextParams {
  hass: HomeAssistant | undefined;
  entity: ParsedMapEntity;
  nowMs?: number;
  days?: number;
}

interface CacheEntry {
  fetchedAtMs: number;
  days: number;
  context: EntityPriorContext;
}

const M_LAT = 111_320;
const DEG_TO_RAD = Math.PI / 180;
const MS_PER_DAY = 86_400_000;
const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_DAYS = 7;
const MAX_ACCURACY_M = 100;
const DEDUP_DIST_M = 35;
const MIN_HEADING_DIST_M = 15;
const MAX_HEADING_GAP_MS = 600_000;
const EXCLUDE_PAD_MS = 120_000;
const MIN_CHORD_M = 100;
const MIN_U = 0.15;
const MAX_U = 0.85;
const MIN_HEADING_COS = 0.55;
const SUPPORT_RADIUS_M = 140;
const MAX_WAYPOINTS = 3;
const MAX_SUPPORT_SAMPLES = 64;
const LAT_RADIUS_DEG = SUPPORT_RADIUS_M / 110_000;

const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function validCoords(attrs: Record<string, unknown>): [number, number] | null {
  const lat = attrs.latitude;
  const lng = attrs.longitude;
  if (
    !isFin(lat)
    || !isFin(lng)
    || lat < -90
    || lat > 90
    || lng < -180
    || lng > 180
    || (lat === 0 && lng === 0)
  ) {
    return null;
  }
  return [lng, lat];
}

function headingFromCourseDeg(courseDeg: number): number {
  const rad = courseDeg * DEG_TO_RAD;
  return Math.atan2(Math.sin(rad), Math.cos(rad));
}

function azimuthRad(lng0: number, lat0: number, lng1: number, lat1: number): number {
  const mLng = planeScale(lat0);
  // Navigation convention: East = dx, North = dy, clockwise from North.
  return Math.atan2((lng1 - lng0) * mLng, (lat1 - lat0) * M_LAT);
}

/** Converts history entries into spatially deduplicated GCJ-02 corridor samples. */
export function buildCorridorSamples(
  entries: NormalizedHistoryEntry[],
  coordType: CoordType,
): CorridorSample[] {
  if (entries.length === 0) {
    return [];
  }
  const sorted = [...entries].sort((a, b) => a.timestampMs - b.timestampMs);
  const out: CorridorSample[] = [];
  for (const entry of sorted) {
    const raw = validCoords(entry.attributes);
    if (!raw) {
      continue;
    }
    const acc = entry.attributes.gps_accuracy;
    if (isFin(acc) && (acc < 0 || acc > MAX_ACCURACY_M)) {
      continue;
    }
    const [gcjLng, gcjLat] = toGcj02(raw[0], raw[1], coordType);
    const motion = extractMotionAttrs(entry.attributes);
    const explicitHeading = motion.courseDeg !== null ? headingFromCourseDeg(motion.courseDeg) : null;
    const prev = out[out.length - 1];
    if (prev) {
      const dist = haversineDistanceMeters(prev.gcjLng, prev.gcjLat, gcjLng, gcjLat);
      const dt = entry.timestampMs - prev.timestampMs;
      if (dist < DEDUP_DIST_M) {
        if (prev.headingRad === null && explicitHeading !== null) {
          prev.headingRad = explicitHeading;
        }
        continue;
      }
      const derivedHeading =
        dist >= MIN_HEADING_DIST_M && dt > 0 && dt <= MAX_HEADING_GAP_MS
          ? azimuthRad(prev.gcjLng, prev.gcjLat, gcjLng, gcjLat)
          : null;
      if (prev.headingRad === null && derivedHeading !== null) {
        prev.headingRad = derivedHeading;
      }
      out.push({
        timestampMs: entry.timestampMs,
        gcjLng,
        gcjLat,
        headingRad: explicitHeading ?? derivedHeading,
      });
      continue;
    }
    out.push({
      timestampMs: entry.timestampMs,
      gcjLng,
      gcjLat,
      headingRad: explicitHeading,
    });
  }
  return out;
}

interface ChordCandidate {
  sample: CorridorSample;
  u: number;
  latDist: number;
  px: number;
  py: number;
  supportCount: number;
}

/** Selects up to three monotonic habitual waypoints between two track points. */
export function inferHabitualWaypoints(
  a: { gcjLng: number; gcjLat: number },
  b: { gcjLng: number; gcjLat: number },
  samples: CorridorSample[],
  excludeStartMs: number,
  excludeEndMs: number,
): Array<[number, number]> {
  if (samples.length === 0) {
    return [];
  }
  const mLng = planeScale(a.gcjLat);
  const bx = (b.gcjLng - a.gcjLng) * mLng;
  const by = (b.gcjLat - a.gcjLat) * M_LAT;
  const chordM = Math.hypot(bx, by);
  if (chordM < MIN_CHORD_M) {
    return [];
  }
  const ux = bx / chordM;
  const uy = by / chordM;
  const maxLat = Math.min(900, Math.max(250, 0.35 * chordM));
  const loMs = excludeStartMs - EXCLUDE_PAD_MS;
  const hiMs = excludeEndMs + EXCLUDE_PAD_MS;

  const candidates: ChordCandidate[] = [];
  for (const s of samples) {
    if (s.timestampMs >= loMs && s.timestampMs <= hiMs) {
      continue;
    }
    if (s.headingRad === null || !Number.isFinite(s.headingRad)) {
      continue;
    }
    const cosAlign = Math.sin(s.headingRad) * ux + Math.cos(s.headingRad) * uy;
    if (cosAlign < MIN_HEADING_COS) {
      continue;
    }
    const px = (s.gcjLng - a.gcjLng) * mLng;
    const py = (s.gcjLat - a.gcjLat) * M_LAT;
    const u = (px * ux + py * uy) / chordM;
    if (u <= MIN_U || u >= MAX_U) {
      continue;
    }
    const latDist = Math.abs(-px * uy + py * ux);
    if (latDist > maxLat) {
      continue;
    }
    candidates.push({ sample: s, u, latDist, px, py, supportCount: 0 });
  }
  if (candidates.length === 0) {
    return [];
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const ci = candidates[i]!;
    for (let j = i + 1; j < candidates.length; j += 1) {
      const cj = candidates[j]!;
      if (Math.hypot(ci.px - cj.px, ci.py - cj.py) <= SUPPORT_RADIUS_M) {
        ci.supportCount += 1;
        cj.supportCount += 1;
      }
    }
  }

  const binSpan = (MAX_U - MIN_U) / MAX_WAYPOINTS;
  const chosen: ChordCandidate[] = [];
  for (let k = 0; k < MAX_WAYPOINTS; k += 1) {
    const binStart = MIN_U + k * binSpan;
    const binEnd = k === MAX_WAYPOINTS - 1 ? MAX_U : binStart + binSpan;
    const center = (binStart + binEnd) * 0.5;
    let best: ChordCandidate | null = null;
    for (const c of candidates) {
      if (c.u < binStart || c.u >= binEnd) {
        continue;
      }
      if (
        !best
        || c.supportCount > best.supportCount
        || (
          c.supportCount === best.supportCount
          && Math.abs(c.u - center) < Math.abs(best.u - center) - 1e-6
        )
        || (
          c.supportCount === best.supportCount
          && Math.abs(Math.abs(c.u - center) - Math.abs(best.u - center)) <= 1e-6
          && c.latDist < best.latDist
        )
      ) {
        best = c;
      }
    }
    if (best) {
      chosen.push(best);
    }
  }

  const minSepM = Math.min(120, chordM * 0.12);
  const spaced: ChordCandidate[] = [];
  for (const cand of chosen) {
    const prev = spaced[spaced.length - 1];
    if (!prev || Math.hypot(cand.px - prev.px, cand.py - prev.py) >= minSepM) {
      spaced.push(cand);
    } else if (cand.supportCount > prev.supportCount) {
      spaced[spaced.length - 1] = cand;
    }
  }
  return spaced.map((c) => [c.sample.gcjLng, c.sample.gcjLat]);
}

function sampleRouteCoords(coords: Array<[number, number]>): Array<[number, number]> {
  if (coords.length <= MAX_SUPPORT_SAMPLES) {
    return coords;
  }
  return Array.from({ length: MAX_SUPPORT_SAMPLES }, (_, i) => {
    const idx = Math.round((i * (coords.length - 1)) / (MAX_SUPPORT_SAMPLES - 1));
    return coords[idx]!;
  });
}

/** Computes the fraction of sampled route vertices within 140 m of eligible history. */
export function computeCorridorSupport(
  coords: Array<[number, number]>,
  samples: CorridorSample[],
  excludeStartMs: number,
  excludeEndMs: number,
): number {
  if (coords.length === 0 || samples.length === 0) {
    return 0;
  }
  const loMs = excludeStartMs - EXCLUDE_PAD_MS;
  const hiMs = excludeEndMs + EXCLUDE_PAD_MS;
  const eligible = samples.filter((s) => s.timestampMs < loMs || s.timestampMs > hiMs);
  if (eligible.length === 0) {
    return 0;
  }
  const sampled = sampleRouteCoords(coords);
  let supported = 0;
  for (const [lng, lat] of sampled) {
    const lngPad = LAT_RADIUS_DEG / Math.max(0.1, Math.cos(lat * DEG_TO_RAD));
    let near = false;
    for (const s of eligible) {
      if (Math.abs(s.gcjLat - lat) > LAT_RADIUS_DEG || Math.abs(s.gcjLng - lng) > lngPad) {
        continue;
      }
      if (haversineDistanceMeters(lng, lat, s.gcjLng, s.gcjLat) <= SUPPORT_RADIUS_M) {
        near = true;
        break;
      }
    }
    if (near) {
      supported += 1;
    }
  }
  return supported / sampled.length;
}

function extractEntityLists(
  response: unknown,
  entityIds: string[],
): Map<string, NormalizedHistoryEntry[]> {
  const out = new Map<string, NormalizedHistoryEntry[]>();
  if (isRec(response)) {
    for (const id of entityIds) {
      const raw = response[id];
      out.set(id, Array.isArray(raw) ? normalizeHistoryEntries(raw) : []);
    }
    return out;
  }
  if (Array.isArray(response)) {
    const groups = response.length > 0 && Array.isArray(response[0])
      ? (response as unknown[][])
      : [response as unknown[]];
    for (let i = 0; i < entityIds.length; i += 1) {
      const id = entityIds[i]!;
      const raw = groups[i];
      out.set(id, Array.isArray(raw) ? normalizeHistoryEntries(raw) : []);
    }
  }
  return out;
}

/** Caches multi-day entity history for tracker enrichment and corridor priors. */
export class CorridorMemoryCache {
  private readonly _ttlMs: number;
  private readonly _defaultDays: number;
  private readonly _now: () => number;
  private readonly _cache = new Map<string, CacheEntry>();

  constructor(opts: CorridorMemoryCacheOptions = {}) {
    this._ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this._defaultDays = opts.defaultDays ?? DEFAULT_DAYS;
    this._now = opts.now ?? (() => Date.now());
  }

  async getPriorContext(params: GetPriorContextParams): Promise<EntityPriorContext> {
    const { hass, entity } = params;
    const now = params.nowMs ?? this._now();
    const days = Math.max(1, params.days ?? this._defaultDays);
    const cached = this._cache.get(entity.entityId);
    if (cached && cached.days === days && now - cached.fetchedAtMs < this._ttlMs) {
      return cached.context;
    }
    if (!hass?.callWS) {
      return { trackerEntries: [], historicalSamples: [], entityEntries: [] };
    }
    const sourceId = entity.sourceEntityId?.startsWith("device_tracker.") ? entity.sourceEntityId : null;
    const entityIds = sourceId && sourceId !== entity.entityId
      ? [entity.entityId, sourceId]
      : [entity.entityId];
    try {
      const response = await hass.callWS<unknown>({
        type: "history/history_during_period",
        start_time: new Date(now - days * MS_PER_DAY).toISOString(),
        end_time: new Date(now).toISOString(),
        entity_ids: entityIds,
        minimal_response: false,
        no_attributes: false,
        significant_changes_only: false,
      });
      const byId = extractEntityLists(response, entityIds);
      const trackerEntries = sourceId
        ? (byId.get(sourceId) ?? [])
        : entity.entityId.startsWith("device_tracker.")
          ? (byId.get(entity.entityId) ?? [])
          : [];
      const combined: NormalizedHistoryEntry[] = [];
      for (const id of entityIds) {
        const list = byId.get(id);
        if (list) {
          combined.push(...list);
        }
      }
      const context: EntityPriorContext = {
        trackerEntries,
        historicalSamples: buildCorridorSamples(combined, entity.coordType),
        entityEntries: byId.get(entity.entityId) ?? [],
      };
      this._cache.set(entity.entityId, { fetchedAtMs: now, days, context });
      return context;
    } catch {
      return { trackerEntries: [], historicalSamples: [], entityEntries: [] };
    }
  }
}
