import type { HistoryTrackPoint, NormalizedHistoryEntry } from "../data/history";
import type { CoordType } from "../types/config";
import { toGcj02, toWgs84 } from "./coord-transform";
import { planeScale, ptDist } from "./spline";

const M_LAT = 111_320;
const DEG_TO_RAD = Math.PI / 180;
const MATCH_WINDOW_MS = 20_000;
const GAP_SPLICE_MS = 90_000;
const MAX_SPLICE_ACCURACY_M = 65;
const MIN_SPLICE_DISTANCE_M = 45;
const PROCESS_ACCEL_Q = 0.35;
const MIN_DT_SEC = 1;
const MAX_DT_SEC = 180;
const DEFAULT_SIGMA_M = 22;
const MIN_SIGMA_M = 6;
const MAX_SIGMA_M = 180;
const MIN_SPEED_FOR_UPDATE_MPS = 0.8;
const VELOCITY_MEAS_VAR = 6.25;
const MAX_SHIFT_SIGMA_RATIO = 0.65;
const MAX_SHIFT_M = 35;

const isFin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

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

function normalizeDeg(raw: number): number {
  const mod = ((raw % 360) + 360) % 360;
  return mod === 360 ? 0 : mod;
}

/** Reads course/heading/bearing in [0, 360) degrees and non-negative speed in m/s. */
export function extractMotionAttrs(attrs: Record<string, unknown>): {
  courseDeg: number | null;
  speedMps: number | null;
} {
  let courseDeg: number | null = null;
  const rawCourse = attrs.course ?? attrs.heading ?? attrs.bearing;
  if (isFin(rawCourse)) {
    courseDeg = normalizeDeg(rawCourse);
  }
  const rawSpeed = attrs.speed;
  const speedMps = isFin(rawSpeed) && rawSpeed >= 0 ? rawSpeed : null;
  return { courseDeg, speedMps };
}

function makeTrackerPoint(
  entry: NormalizedHistoryEntry,
  rawLng: number,
  rawLat: number,
  accuracy: number,
  coordType: CoordType,
): HistoryTrackPoint {
  const [gcjLng, gcjLat] = toGcj02(rawLng, rawLat, coordType);
  const [wgsLng, wgsLat] = toWgs84(rawLng, rawLat, coordType);
  const motion = extractMotionAttrs(entry.attributes);
  return {
    timestampMs: entry.timestampMs,
    rawLng,
    rawLat,
    gcjLng,
    gcjLat,
    wgsLng,
    wgsLat,
    gpsAccuracy: accuracy,
    state: entry.state,
    zoneId: null,
    zoneLabel: null,
    courseDeg: motion.courseDeg,
    speedMps: motion.speedMps,
  };
}

/** Merges device_tracker telemetry onto anchors and splices valid fixes into gaps. */
export function mergeTrackerTelemetry(
  anchors: HistoryTrackPoint[],
  trackerEntries: NormalizedHistoryEntry[],
  coordType: CoordType,
): HistoryTrackPoint[] {
  if (anchors.length === 0 || trackerEntries.length === 0) {
    return anchors.slice();
  }
  const sorted = [...trackerEntries].sort((a, b) => a.timestampMs - b.timestampMs);
  const merged = anchors.map((pt) => ({ ...pt }));

  let head = 0;
  for (const anchor of merged) {
    while (head < sorted.length && sorted[head]!.timestampMs < anchor.timestampMs - MATCH_WINDOW_MS) {
      head += 1;
    }
    const candidates: Array<{ entry: NormalizedHistoryEntry; dt: number }> = [];
    for (let j = head; j < sorted.length; j += 1) {
      const entry = sorted[j]!;
      const dt = entry.timestampMs - anchor.timestampMs;
      if (dt > MATCH_WINDOW_MS) {
        break;
      }
      candidates.push({ entry, dt: Math.abs(dt) });
    }
    candidates.sort((a, b) => a.dt - b.dt);
    for (const { entry } of candidates) {
      const motion = extractMotionAttrs(entry.attributes);
      if (!isFin(anchor.courseDeg) && motion.courseDeg !== null) {
        anchor.courseDeg = motion.courseDeg;
      }
      if (!isFin(anchor.speedMps) && motion.speedMps !== null) {
        anchor.speedMps = motion.speedMps;
      }
      const acc = entry.attributes.gps_accuracy;
      if (isFin(acc) && acc >= 0 && (!isFin(anchor.gpsAccuracy) || acc < anchor.gpsAccuracy)) {
        anchor.gpsAccuracy = acc;
      }
    }
  }

  const out: HistoryTrackPoint[] = [];
  let scan = 0;
  for (let i = 0; i < merged.length; i += 1) {
    const prev = merged[i]!;
    out.push(prev);
    if (i === merged.length - 1) {
      break;
    }
    const next = merged[i + 1]!;
    if (next.timestampMs - prev.timestampMs <= GAP_SPLICE_MS) {
      continue;
    }
    while (scan < sorted.length && sorted[scan]!.timestampMs <= prev.timestampMs) {
      scan += 1;
    }
    for (let j = scan; j < sorted.length; j += 1) {
      const entry = sorted[j]!;
      if (entry.timestampMs >= next.timestampMs) {
        break;
      }
      const coords = validCoords(entry.attributes);
      const acc = entry.attributes.gps_accuracy;
      if (!coords || !isFin(acc) || acc < 0 || acc > MAX_SPLICE_ACCURACY_M) {
        continue;
      }
      const candidate = makeTrackerPoint(entry, coords[0], coords[1], acc, coordType);
      if (ptDist(candidate, prev) > MIN_SPLICE_DISTANCE_M && ptDist(candidate, next) > MIN_SPLICE_DISTANCE_M) {
        out.push(candidate);
      }
    }
  }
  return out;
}

interface AxisResult {
  pos: Float64Array;
  vel: Float64Array;
}

function smoothAxisRts(
  obsPos: Float64Array,
  posVar: Float64Array,
  obsVel: Float64Array,
  hasVel: Uint8Array,
  dts: Float64Array,
): AxisResult {
  const n = obsPos.length;
  const xf0 = new Float64Array(n);
  const xf1 = new Float64Array(n);
  const pf00 = new Float64Array(n);
  const pf01 = new Float64Array(n);
  const pf11 = new Float64Array(n);
  const xp0 = new Float64Array(n);
  const xp1 = new Float64Array(n);
  const pp00 = new Float64Array(n);
  const pp01 = new Float64Array(n);
  const pp11 = new Float64Array(n);

  xf0[0] = obsPos[0]!;
  xf1[0] = hasVel[0] ? obsVel[0]! : 0;
  pf00[0] = posVar[0]!;
  pf01[0] = 0;
  pf11[0] = hasVel[0] ? VELOCITY_MEAS_VAR : 100;

  for (let i = 1; i < n; i += 1) {
    const dt = dts[i]!;
    const dt2 = dt * dt;
    const dt3 = dt2 * dt;
    // Continuous white-noise acceleration process covariance for [position, velocity].
    const q00 = PROCESS_ACCEL_Q * (dt3 / 3);
    const q01 = PROCESS_ACCEL_Q * (dt2 / 2);
    const q11 = PROCESS_ACCEL_Q * dt;

    const px0 = xf0[i - 1]! + dt * xf1[i - 1]!;
    const px1 = xf1[i - 1]!;
    const p00 = pf00[i - 1]! + 2 * dt * pf01[i - 1]! + dt2 * pf11[i - 1]! + q00;
    const p01 = pf01[i - 1]! + dt * pf11[i - 1]! + q01;
    const p11 = pf11[i - 1]! + q11;

    xp0[i] = px0;
    xp1[i] = px1;
    pp00[i] = p00;
    pp01[i] = p01;
    pp11[i] = p11;

    const sPos = p00 + posVar[i]!;
    const k0 = p00 / sPos;
    const k1 = p01 / sPos;
    const innovPos = obsPos[i]! - px0;
    let ux0 = px0 + k0 * innovPos;
    let ux1 = px1 + k1 * innovPos;
    let up00 = Math.max(1e-9, (1 - k0) * p00);
    let up01 = (1 - k0) * p01;
    let up11 = Math.max(1e-9, p11 - k1 * p01);

    if (hasVel[i]) {
      const sVel = up11 + VELOCITY_MEAS_VAR;
      const kv0 = up01 / sVel;
      const kv1 = up11 / sVel;
      const innovVel = obsVel[i]! - ux1;
      ux0 += kv0 * innovVel;
      ux1 += kv1 * innovVel;
      up00 = Math.max(1e-9, up00 - kv0 * up01);
      up01 = (1 - kv1) * up01;
      up11 = Math.max(1e-9, (1 - kv1) * up11);
    }

    xf0[i] = ux0;
    xf1[i] = ux1;
    pf00[i] = up00;
    pf01[i] = up01;
    pf11[i] = up11;
  }

  const xs0 = new Float64Array(xf0);
  const xs1 = new Float64Array(xf1);
  for (let i = n - 2; i >= 0; i -= 1) {
    const dt = dts[i + 1]!;
    const p00 = pp00[i + 1]!;
    const p01 = pp01[i + 1]!;
    const p11 = pp11[i + 1]!;
    const det = p00 * p11 - p01 * p01;
    if (det <= 1e-12) {
      continue;
    }
    const inv00 = p11 / det;
    const inv01 = -p01 / det;
    const inv11 = p00 / det;
    const a00 = pf00[i]! + dt * pf01[i]!;
    const a01 = pf01[i]!;
    const a10 = pf01[i]! + dt * pf11[i]!;
    const a11 = pf11[i]!;

    const g00 = a00 * inv00 + a01 * inv01;
    const g01 = a00 * inv01 + a01 * inv11;
    const g10 = a10 * inv00 + a11 * inv01;
    const g11 = a10 * inv01 + a11 * inv11;

    const dx0 = xs0[i + 1]! - xp0[i + 1]!;
    const dx1 = xs1[i + 1]! - xp1[i + 1]!;
    xs0[i] = xf0[i]! + g00 * dx0 + g01 * dx1;
    xs1[i] = xf1[i]! + g10 * dx0 + g11 * dx1;
  }
  return { pos: xs0, vel: xs1 };
}

function clampSigma(gpsAccuracy: number | null | undefined): number {
  const raw = isFin(gpsAccuracy) ? gpsAccuracy : DEFAULT_SIGMA_M;
  return Math.min(MAX_SIGMA_M, Math.max(MIN_SIGMA_M, raw));
}

/**
 * Applies a 2D decoupled Constant-Velocity RTS smoother to a track.
 * Heading uses navigation convention Math.atan2(vxEast, vyNorth), clockwise from North.
 */
export function smoothTrackRts(points: HistoryTrackPoint[]): HistoryTrackPoint[] {
  const n = points.length;
  if (n === 0) {
    return [];
  }
  if (n === 1) {
    const p = points[0]!;
    const headingRad = isFin(p.courseDeg) ? Math.atan2(Math.sin(p.courseDeg * DEG_TO_RAD), Math.cos(p.courseDeg * DEG_TO_RAD)) : 0;
    return [{ ...p, headingRad }];
  }

  const lng0 = points[0]!.gcjLng;
  const lat0 = points[0]!.gcjLat;
  const mLng = planeScale(lat0);

  const obsX = new Float64Array(n);
  const obsY = new Float64Array(n);
  const sigmas = new Float64Array(n);
  const posVar = new Float64Array(n);
  const obsVx = new Float64Array(n);
  const obsVy = new Float64Array(n);
  const hasVel = new Uint8Array(n);
  const dts = new Float64Array(n);

  for (let i = 0; i < n; i += 1) {
    const p = points[i]!;
    obsX[i] = (p.gcjLng - lng0) * mLng;
    obsY[i] = (p.gcjLat - lat0) * M_LAT;
    const sigma = clampSigma(p.gpsAccuracy);
    sigmas[i] = sigma;
    posVar[i] = sigma * sigma;
    if (isFin(p.speedMps) && p.speedMps >= MIN_SPEED_FOR_UPDATE_MPS && isFin(p.courseDeg)) {
      const rad = p.courseDeg * DEG_TO_RAD;
      obsVx[i] = p.speedMps * Math.sin(rad);
      obsVy[i] = p.speedMps * Math.cos(rad);
      hasVel[i] = 1;
    }
    if (i > 0) {
      const dtSec = (p.timestampMs - points[i - 1]!.timestampMs) / 1000;
      dts[i] = Math.min(MAX_DT_SEC, Math.max(MIN_DT_SEC, Number.isFinite(dtSec) ? dtSec : MIN_DT_SEC));
    }
  }

  const east = smoothAxisRts(obsX, posVar, obsVx, hasVel, dts);
  const north = smoothAxisRts(obsY, posVar, obsVy, hasVel, dts);

  const out: HistoryTrackPoint[] = new Array<HistoryTrackPoint>(n);
  for (let i = 0; i < n; i += 1) {
    const p = points[i]!;
    const vx = east.vel[i]!;
    const vy = north.vel[i]!;
    // Navigation convention: East = vx, North = vy, clockwise from North.
    const headingRad =
      Math.hypot(vx, vy) >= 1e-4
        ? Math.atan2(vx, vy)
        : isFin(p.courseDeg)
          ? Math.atan2(Math.sin(p.courseDeg * DEG_TO_RAD), Math.cos(p.courseDeg * DEG_TO_RAD))
          : 0;

    if (i === 0 || i === n - 1 || p.zoneId !== null) {
      out[i] = { ...p, headingRad };
      continue;
    }

    let dx = east.pos[i]! - obsX[i]!;
    let dy = north.pos[i]! - obsY[i]!;
    const shift = Math.hypot(dx, dy);
    const maxShift = Math.min(MAX_SHIFT_SIGMA_RATIO * sigmas[i]!, MAX_SHIFT_M);
    if (shift > maxShift && shift > 0) {
      const scale = maxShift / shift;
      dx *= scale;
      dy *= scale;
    }
    const gcjLng = lng0 + (obsX[i]! + dx) / mLng;
    const gcjLat = lat0 + (obsY[i]! + dy) / M_LAT;
    const [wgsLng, wgsLat] = shift > 1e-6 ? toWgs84(gcjLng, gcjLat, "gcj02") : [p.wgsLng, p.wgsLat];
    out[i] = { ...p, gcjLng, gcjLat, wgsLng, wgsLat, headingRad };
  }
  return out;
}
