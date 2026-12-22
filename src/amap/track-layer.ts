import { clamp } from "es-toolkit";
import {
  computeNormT,
  findBlackoutGaps,
  resolvePrimaryLegIndex,
  sampleTrackGradientColor,
  type HistoryTrackPoint,
  type HistoryTripLeg,
  type PlaybackSample,
  type TrackSegment,
} from "../data/history";
import { ptDist } from "../geo/spline";
import type {
  AMapCustomLayer,
  AMapMap,
  AMapMarker,
  AMapNamespace,
  AMapPixel,
  AMapPolyline,
} from "../types/amap";

const MAX_ANCHOR_DOTS = 64;
const PRIMARY_ANCHOR_SPACING_M = 40;
const SECONDARY_ANCHOR_SPACING_M = 75;
const CHEV_ARM = 4.2;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const GRADIENT_BUCKETS = 96;
const VIEW_PAD = 24;
const MAX_CHEVRONS = 4000;

interface TrackMetricsCache {
  anchorsRef: HistoryTrackPoint[] | undefined;
  len: number;
  cumM: Float64Array;
  totalM: number;
  normT: number[];
  simFlags: Uint8Array;
}

const metricsCache = new WeakMap<HistoryTrackPoint[], TrackMetricsCache>();

export interface TrackRibbonState {
  legs: HistoryTripLeg[];
  points?: HistoryTrackPoint[];
  isDark: boolean;
  focusedLegIndex?: number | null;
  activeTimestampMs?: number | null;
}

// Tuple: [x0, y0, x1, y1, t0, t1, isSimulated].
type Edge = [number, number, number, number, number, number, boolean];

export interface TrackAnchorDot {
  point: HistoryTrackPoint;
  primary: boolean;
  legIndex?: number;
}

export type TrackAnchorInput = HistoryTrackPoint | TrackAnchorDot;

export interface PlaybackMarkerOptions {
  label?: string;
  isDark?: boolean;
}

function buildDot(options?: PlaybackMarkerOptions): HTMLElement {
  const el = document.createElement("div");
  el.className = "ha-amap-playback-marker";
  el.setAttribute("data-playback-marker", "true");
  if (options?.label) {
    el.title = options.label;
  }
  el.style.cssText = `width:16px;height:16px;border-radius:50%;background:#03a9f4;border:3px solid ${options?.isDark === false ? "#fff" : "#f8fafc"};box-shadow:0 0 0 4px rgba(3,169,244,.28),0 2px 8px rgba(0,0,0,.38);box-sizing:border-box;pointer-events:none;will-change:transform`;
  return el;
}

function formatAnchorTooltip(pt: HistoryTrackPoint): string {
  const d = new Date(pt.timestampMs);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const parts = [`实测上报 ${sameDay ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`}`];
  if (typeof pt.gpsAccuracy === "number" && Number.isFinite(pt.gpsAccuracy)) {
    parts.push(`精度 ±${Math.round(pt.gpsAccuracy)}m`);
  }
  if (typeof pt.speedMps === "number" && Number.isFinite(pt.speedMps) && pt.speedMps >= 0.5) {
    parts.push(`${Math.round(pt.speedMps * 3.6)} km/h`);
  }
  return parts.join(" · ");
}

function buildAnchorDot(pt: HistoryTrackPoint, primary: boolean, isDark: boolean): HTMLElement {
  const el = document.createElement("div");
  el.className = "ha-amap-track-anchor";
  el.setAttribute("data-track-anchor", "true");
  el.setAttribute("data-anchor-primary", String(primary));
  el.title = formatAnchorTooltip(pt);
  el.style.cssText = primary
    ? `width:10px;height:10px;border-radius:50%;background:#fff;border:2.5px solid ${isDark ? "#0ea5e9" : "#0284c7"};box-shadow:${isDark ? "0 0 0 1.5px rgba(15,23,42,.88),0 1px 4px rgba(0,0,0,.55)" : "0 0 0 1.5px rgba(255,255,255,.92),0 1px 4px rgba(15,23,42,.28)"};box-sizing:border-box;cursor:pointer`
    : `width:8px;height:8px;border-radius:50%;background:#fff;border:2px solid ${isDark ? "#38bdf8" : "#0284c7"};opacity:0.78;box-shadow:0 0 0 1px rgba(15,23,42,.72);box-sizing:border-box;cursor:pointer`;
  return el;
}

function dedupeRun(run: TrackAnchorDot[], minSpacingM: number): TrackAnchorDot[] {
  if (run.length <= 2) {
    return run.slice();
  }
  const first = run[0]!;
  const last = run[run.length - 1]!;
  const out: TrackAnchorDot[] = [first];
  for (let i = 1; i < run.length - 1; i += 1) {
    const item = run[i]!;
    if (
      ptDist(item.point, out[out.length - 1]!.point) >= minSpacingM
      && ptDist(item.point, last.point) >= minSpacingM
    ) {
      out.push(item);
    }
  }
  out.push(last);
  return out;
}

function evenSubsample(items: TrackAnchorDot[], cap: number): TrackAnchorDot[] {
  if (cap <= 0) return [];
  if (items.length <= cap) return items;
  if (cap === 1) return [items[0]!];
  return Array.from({ length: cap }, (_, k) => items[Math.round((k * (items.length - 1)) / (cap - 1))]!);
}

function selectAnchorDots(anchors: TrackAnchorInput[]): TrackAnchorDot[] {
  if (anchors.length === 0) {
    return [];
  }
  const normalized: TrackAnchorDot[] = anchors.map((a) => ("point" in a ? a : { point: a, primary: true }));
  const deduped: TrackAnchorDot[] = [];
  let i = 0;
  while (i < normalized.length) {
    const primary = normalized[i]!.primary;
    let j = i + 1;
    while (j < normalized.length && normalized[j]!.primary === primary) {
      j += 1;
    }
    deduped.push(...dedupeRun(normalized.slice(i, j), primary ? PRIMARY_ANCHOR_SPACING_M : SECONDARY_ANCHOR_SPACING_M));
    i = j;
  }
  if (deduped.length <= MAX_ANCHOR_DOTS) {
    return deduped;
  }
  const keepPrimary = new Set(evenSubsample(deduped.filter((d) => d.primary), MAX_ANCHOR_DOTS));
  const keepSecondary = new Set(evenSubsample(deduped.filter((d) => !d.primary), Math.max(0, MAX_ANCHOR_DOTS - keepPrimary.size)));
  return deduped.filter((d) => keepPrimary.has(d) || keepSecondary.has(d));
}

function segOpts(s: TrackSegment) {
  return {
    strokeColor: s.strokeColor,
    strokeWeight: s.strokeWeight ?? 5,
    strokeOpacity: s.strokeOpacity ?? 0.86,
    strokeStyle: s.strokeStyle ?? "solid",
    ...(s.strokeDasharray ? { strokeDasharray: s.strokeDasharray } : {}),
    isOutline: s.isOutline ?? true,
    outlineColor: s.outlineColor ?? "#0b1120",
    borderWeight: s.borderWeight ?? 1.5,
    showDir: s.showDir ?? true,
    zIndex: s.zIndex ?? (55 + s.index),
  };
}

function rmOverlay(map: AMapMap | null, target: AMapPolyline[] | AMapMarker[] | AMapMarker | null): void {
  if (map && target && (!Array.isArray(target) || target.length > 0)) {
    try {
      map.remove(target);
    } catch {
      // Ignore removal errors when the map instance is inactive.
    }
  }
}

const optSig = (o: ReturnType<typeof segOpts>) =>
  `${o.strokeColor}|${o.strokeWeight}|${o.strokeOpacity}|${o.strokeStyle}|${o.zIndex}|${o.showDir}`;

const hy = Math.hypot;
const near = (ax: number, ay: number, bx: number, by: number) => hy(ax - bx, ay - by) < 0.01;
const pxX = (p: AMapPixel) => p.getX?.() ?? p.x;
const pxY = (p: AMapPixel) => p.getY?.() ?? p.y;
const snap5 = (v: number) => Math.round(v * 1e5) / 1e5;
const snap6 = (v: number) => Math.round(v * 1e6) / 1e6;

function mercY(lat: number): number {
  const cl = clamp(lat, -85, 85);
  return RAD_TO_DEG * Math.log(Math.tan(Math.PI * 0.25 + cl * DEG_TO_RAD * 0.5));
}

function invMercY(my: number): number {
  return RAD_TO_DEG * (2 * Math.atan(Math.exp(my * DEG_TO_RAD)) - Math.PI * 0.5);
}

function solve8x8(matrix: number[][], rhs: number[]): number[] | null {
  const n = 8;
  const a = matrix.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let best = Math.abs(a[col]![col]!);
    for (let r = col + 1; r < n; r += 1) {
      const mag = Math.abs(a[r]![col]!);
      if (mag > best) {
        best = mag;
        pivot = r;
      }
    }
    if (!Number.isFinite(best) || best < 1e-12) return null;
    if (pivot !== col) {
      const tmp = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = tmp;
    }
    const diag = a[col]![col]!;
    for (let r = col + 1; r < n; r += 1) {
      const factor = a[r]![col]! / diag;
      if (factor === 0) continue;
      for (let c = col; c <= n; c += 1) {
        a[r]![c] = a[r]![c]! - factor * a[col]![c]!;
      }
    }
  }
  const sol = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r -= 1) {
    let sum = a[r]![n]!;
    for (let c = r + 1; c < n; c += 1) {
      sum -= a[r]![c]! * sol[c]!;
    }
    const val = sum / a[r]![r]!;
    if (!Number.isFinite(val)) return null;
    sol[r] = val;
  }
  return sol;
}

// Build a 4-corner Web-Mercator homography so projections stay sub-pixel with few map calls.
function buildFrameProjector(
  rawProj: (lng: number, lat: number) => [number, number],
  cLng: number,
  cLat: number,
  mapZoom: number,
): (lng: number, lat: number) => [number, number] {
  // Snap center and corners to 1e-5 deg to avoid AMap LngLat quantization.
  const cLng5 = snap5(cLng);
  const cLat5 = snap5(clamp(cLat, -85, 85));
  const cMerc = mercY(cLat5);
  const z = Number.isFinite(mapZoom) ? mapZoom : 15;
  const span = Math.max(0.005, Math.min(4, snap5(360 / Math.pow(2, z - 2))));
  const latLo = snap5(clamp(invMercY(cMerc - span), -85, 85));
  const latHi = snap5(clamp(invMercY(cMerc + span), -85, 85));
  const lngLo = snap5(cLng5 - span);
  const lngHi = snap5(cLng5 + span);
  const corners = [
    [lngLo, latLo],
    [lngHi, latLo],
    [lngHi, latHi],
    [lngLo, latHi],
  ] as const;

  const sampled: Array<{ u: number; v: number; x: number; y: number }> = [];
  let sumX = 0;
  let sumY = 0;
  for (const [lng, lat] of corners) {
    const [x, y] = rawProj(lng, lat);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return rawProj;
    sampled.push({ u: (lng - cLng5) / span, v: (mercY(lat) - cMerc) / span, x, y });
    sumX += x;
    sumY += y;
  }
  const ox = sumX / 4;
  const oy = sumY / 4;
  let sxy = 1;
  for (const pt of sampled) {
    const d = hy(pt.x - ox, pt.y - oy);
    if (d > sxy) sxy = d;
  }

  const mat: number[][] = [];
  const rhs: number[] = [];
  for (const pt of sampled) {
    const X = (pt.x - ox) / sxy;
    const Y = (pt.y - oy) / sxy;
    mat.push([pt.u, pt.v, 1, 0, 0, 0, -pt.u * X, -pt.v * X]);
    rhs.push(X);
    mat.push([0, 0, 0, pt.u, pt.v, 1, -pt.u * Y, -pt.v * Y]);
    rhs.push(Y);
  }
  const sol = solve8x8(mat, rhs);
  if (!sol) return rawProj;
  const [a, b, c, d, e, f, g, h] = sol as [number, number, number, number, number, number, number, number];
  const evalHomo = (lng: number, lat: number): [number, number] | null => {
    const u = (lng - cLng5) / span;
    const v = (mercY(lat) - cMerc) / span;
    const denom = g * u + h * v + 1;
    if (!Number.isFinite(denom) || Math.abs(denom) < 1e-6) return null;
    const xh = ox + sxy * ((a * u + b * v + c) / denom);
    const yh = oy + sxy * ((d * u + e * v + f) / denom);
    return Number.isFinite(xh) && Number.isFinite(yh) ? [xh, yh] : null;
  };

  for (let i = 0; i < 4; i += 1) {
    const [lng, lat] = corners[i]!;
    const est = evalHomo(lng, lat);
    if (!est || hy(est[0] - sampled[i]!.x, est[1] - sampled[i]!.y) > 1.5) return rawProj;
  }

  // Sample 8 center offsets to cancel Math.round bias.
  const pxSpanX = Math.max(1, hy(sampled[1]!.x - sampled[0]!.x, sampled[1]!.y - sampled[0]!.y));
  const pxSpanY = Math.max(1, hy(sampled[2]!.x - sampled[1]!.x, sampled[2]!.y - sampled[1]!.y));
  const degPerPx = Math.max((2 * span) / pxSpanX, (2 * span) / pxSpanY);
  const ditherStep = Math.max(1e-5, snap5(degPerPx * 0.65));
  let bxSum = 0;
  let bySum = 0;
  let count = 0;
  for (let k = 0; k < 8; k += 1) {
    const dlng = snap6(cLng5 + (k - 3.5) * ditherStep);
    const dlat = snap6(clamp(cLat5 + (((k * 3) % 8) - 3.5) * ditherStep, -85, 85));
    const [rx, ry] = rawProj(dlng, dlat);
    const est = evalHomo(dlng, dlat);
    if (Number.isFinite(rx) && Number.isFinite(ry) && est) {
      bxSum += rx - est[0];
      bySum += ry - est[1];
      count += 1;
    }
  }
  const bx = count > 0 ? bxSum / count : 0;
  const by = count > 0 ? bySum / count : 0;

  return (lng: number, lat: number): [number, number] => {
    const est = evalHomo(lng, lat);
    return est ? [est[0] + bx, est[1] + by] : rawProj(lng, lat);
  };
}

function getTrackMetrics(pts: HistoryTrackPoint[], anchors: HistoryTrackPoint[] | undefined): TrackMetricsCache {
  const cached = metricsCache.get(pts);
  if (cached && cached.len === pts.length && cached.anchorsRef === anchors) {
    return cached;
  }
  const n = pts.length;
  const cumM = new Float64Array(n);
  for (let i = 1; i < n; i += 1) {
    cumM[i] = cumM[i - 1]! + ptDist(pts[i - 1]!, pts[i]!);
  }
  const normT = computeNormT(pts);
  const gaps = findBlackoutGaps(anchors ?? pts).filter(([g0, g1]) => {
    const sp = pts.filter((p) => p.timestampMs >= g0 && p.timestampMs <= g1);
    return !(sp.length > 2 && sp.some((p) => p.confidence !== "gap"));
  });
  const simFlags = new Uint8Array(Math.max(0, n - 1));
  for (let i = 0; i < n - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const mid = (a.timestampMs + b.timestampMs) * 0.5;
    const sim = gaps.some(([g0, g1]) =>
      a.timestampMs < g1 && b.timestampMs > g0 && ((mid >= g0 && mid <= g1) || (g0 >= a.timestampMs && g1 <= b.timestampMs)),
    ) || (a.confidence ?? b.confidence) === "inferred";
    simFlags[i] = sim ? 1 : 0;
  }
  const entry: TrackMetricsCache = {
    anchorsRef: anchors,
    len: n,
    cumM,
    totalM: cumM[n - 1] ?? 0,
    normT,
    simFlags,
  };
  metricsCache.set(pts, entry);
  return entry;
}

function sampleAtArc(
  pts: HistoryTrackPoint[],
  cumM: Float64Array,
  simFlags: Uint8Array,
  s: number,
): { lng: number; lat: number; isSim: boolean } {
  const n = pts.length;
  let lo = 0;
  let hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumM[mid]! <= s) lo = mid;
    else hi = mid - 1;
  }
  const s0 = cumM[lo]!;
  const segLen = cumM[lo + 1]! - s0;
  const f = segLen > 1e-6 ? clamp((s - s0) / segLen, 0, 1) : 0;
  const p0 = pts[lo]!;
  const p1 = pts[lo + 1]!;
  return {
    lng: p0.gcjLng + (p1.gcjLng - p0.gcjLng) * f,
    lat: p0.gcjLat + (p1.gcjLat - p0.gcjLat) * f,
    isSim: simFlags[lo] === 1,
  };
}

function clipSegmentToViewport(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  vw: number,
  vh: number,
): [number, number] | null {
  const minX = -VIEW_PAD;
  const maxX = vw + VIEW_PAD;
  const minY = -VIEW_PAD;
  const maxY = vh + VIEW_PAD;
  let t0 = 0;
  let t1 = 1;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const checks: Array<[number, number]> = [
    [-dx, x0 - minX],
    [dx, maxX - x0],
    [-dy, y0 - minY],
    [dy, maxY - y0],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  return [t0, t1];
}

function decimate(edges: Edge[]): Edge[] {
  const out: Edge[] = [];
  let c: Edge | undefined;
  for (const e of edges) {
    if (c && near(e[0], e[1], c[2], c[3]) && e[6] === c[6] && hy(c[2] - c[0], c[3] - c[1]) < 1.25) {
      c[2] = e[2];
      c[3] = e[3];
      c[5] = e[5];
    } else {
      if (c) out.push(c);
      c = [...e];
    }
  }
  if (c) out.push(c);
  return out;
}

function drawEdges(
  c: CanvasRenderingContext2D,
  edges: Edge[],
  lw: number,
  dk: boolean,
  vw: number,
  vh: number,
  solid?: string,
): void {
  c.lineWidth = lw;
  const inView = (x0: number, y0: number, x1: number, y1: number) =>
    Math.max(x0, x1) >= -VIEW_PAD
    && Math.min(x0, x1) <= vw + VIEW_PAD
    && Math.max(y0, y1) >= -VIEW_PAD
    && Math.min(y0, y1) <= vh + VIEW_PAD;
  if (solid) {
    c.strokeStyle = solid;
    c.beginPath();
    let lx = NaN, ly = NaN;
    for (const [x0, y0, x1, y1] of edges) {
      if (!inView(x0, y0, x1, y1)) {
        lx = NaN;
        ly = NaN;
        continue;
      }
      if (!near(x0, y0, lx, ly)) c.moveTo(x0, y0);
      c.lineTo(x1, y1);
      lx = x1;
      ly = y1;
    }
    c.stroke();
    return;
  }
  let openBucket = -1;
  let lx = NaN, ly = NaN;
  const flushBucket = () => {
    if (openBucket >= 0) {
      c.stroke();
      openBucket = -1;
      lx = NaN;
      ly = NaN;
    }
  };
  for (const [x0, y0, x1, y1, t0, t1] of edges) {
    if (near(x0, y0, x1, y1) || !inView(x0, y0, x1, y1)) {
      lx = NaN;
      ly = NaN;
      continue;
    }
    if (Math.abs(t1 - t0) <= 0.015) {
      const bucket = Math.round(((t0 + t1) * 0.5) * GRADIENT_BUCKETS);
      if (bucket !== openBucket) {
        flushBucket();
        openBucket = bucket;
        c.strokeStyle = sampleTrackGradientColor(bucket / GRADIENT_BUCKETS, dk);
        c.beginPath();
      }
      if (!near(x0, y0, lx, ly)) c.moveTo(x0, y0);
      c.lineTo(x1, y1);
      lx = x1;
      ly = y1;
      continue;
    }
    flushBucket();
    const g = c.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, sampleTrackGradientColor(t0, dk));
    g.addColorStop(1, sampleTrackGradientColor(t1, dk));
    c.strokeStyle = g;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();
  }
  flushBucket();
}

function buildEdges(scPts: Array<[number, number]>, normT: number[], simFlags: Uint8Array): Edge[] {
  const out: Edge[] = [];
  for (let i = 0; i < scPts.length - 1; i += 1) {
    const [x0, y0] = scPts[i]!, [x1, y1] = scPts[i + 1]!;
    out.push([x0, y0, x1, y1, normT[i]!, normT[i + 1]!, simFlags[i] === 1]);
  }
  return out;
}

function drawWorldChevrons(
  c: CanvasRenderingContext2D,
  pts: HistoryTrackPoint[],
  metrics: TrackMetricsCache,
  scPts: Array<[number, number]>,
  frameProj: (lng: number, lat: number) => [number, number],
  refLng: number,
  refLat: number,
  vw: number,
  vh: number,
  activeTs: number | null,
  puckArcM: number,
  alphaScale = 1,
): void {
  const { cumM, totalM, simFlags } = metrics;
  if (totalM <= 0 || pts.length < 2) return;
  const dLat100 = 100 / 111_320;
  const dLng100 = dLat100 / Math.max(0.15, Math.cos(refLat * DEG_TO_RAD));
  const [rx, ry] = frameProj(refLng, refLat);
  const [ex, ey] = frameProj(refLng + dLng100, refLat);
  const [nx, ny] = frameProj(refLng, refLat + dLat100);
  const pxPerM = (hy(ex - rx, ey - ry) + hy(nx - rx, ny - ry)) / 200;
  if (!Number.isFinite(pxPerM) || pxPerM <= 1e-4) return;
  const metersPerPx = 1 / pxPerM;
  const stepM = Math.pow(2, Math.ceil(Math.log2(Math.max(0.25, 52 * metersPerPx))));
  const pxPerStep = stepM / metersPerPx;
  const maxS = activeTs === null ? totalM - 6 * metersPerPx : Math.min(totalM, puckArcM - 6 * metersPerPx);
  if (maxS < stepM) return;

  const tangentHalfM = clamp(8 * metersPerPx, 5, 24);
  const maxM = Math.floor(maxS / stepM);
  c.strokeStyle = "#fff";
  c.lineWidth = 1.65;
  c.lineCap = c.lineJoin = "round";

  const drawAtM = (m: number): boolean => {
    const lodAlpha = (m & 1) === 0 ? 1 : clamp((pxPerStep - 54) / 34, 0, 1);
    if (lodAlpha <= 0.02) return false;
    const s = m * stepM;
    const revealAlpha = activeTs === null
      ? 1
      : clamp((puckArcM - 6 * metersPerPx - s) / Math.max(1e-3, 18 * metersPerPx), 0, 1);
    if (revealAlpha <= 0.02) return false;
    const cur = sampleAtArc(pts, cumM, simFlags, s);
    const [px, py] = frameProj(cur.lng, cur.lat);
    if (px < -VIEW_PAD || px > vw + VIEW_PAD || py < -VIEW_PAD || py > vh + VIEW_PAD) return false;
    const back = sampleAtArc(pts, cumM, simFlags, Math.max(0, s - tangentHalfM));
    const fwd = sampleAtArc(pts, cumM, simFlags, Math.min(totalM, s + tangentHalfM));
    const [xBack, yBack] = frameProj(back.lng, back.lat);
    const [xFwd, yFwd] = frameProj(fwd.lng, fwd.lat);
    if (hy(xFwd - xBack, yFwd - yBack) < 0.05) return false;
    const a = Math.atan2(yFwd - yBack, xFwd - xBack);
    c.globalAlpha = (cur.isSim ? 0.68 : 0.9) * lodAlpha * revealAlpha * alphaScale;
    c.beginPath();
    c.moveTo(px + Math.cos(a + 2.4) * CHEV_ARM, py + Math.sin(a + 2.4) * CHEV_ARM);
    c.lineTo(px, py);
    c.lineTo(px + Math.cos(a - 2.4) * CHEV_ARM, py + Math.sin(a - 2.4) * CHEV_ARM);
    c.stroke();
    return true;
  };

  if (maxM <= MAX_CHEVRONS) {
    for (let m = 1; m <= maxM; m += 1) {
      drawAtM(m);
    }
  } else {
    // Clip long segments to the viewport so chevron iteration stays bounded.
    let drawn = 0;
    for (let i = 0; i < pts.length - 1 && drawn < MAX_CHEVRONS; i += 1) {
      const s0 = cumM[i]!;
      const s1 = cumM[i + 1]!;
      if (s1 < stepM || s0 > maxS || s1 <= s0) continue;
      const [x0, y0] = scPts[i]!;
      const [x1, y1] = scPts[i + 1]!;
      const clipped = clipSegmentToViewport(x0, y0, x1, y1, vw, vh);
      if (!clipped) continue;
      const segLen = s1 - s0;
      const loS = Math.max(stepM, s0 + clipped[0] * segLen);
      const hiS = Math.min(maxS, s0 + clipped[1] * segLen);
      const mStart = Math.max(1, Math.ceil(loS / stepM));
      const mEnd = Math.min(maxM, Math.floor(hiS / stepM));
      for (let m = mStart; m <= mEnd && drawn < MAX_CHEVRONS; m += 1) {
        if (drawAtM(m)) drawn += 1;
      }
    }
  }
  c.globalAlpha = 1;
}

/** Controls history trajectory ribbons, leg-bounds polylines, and playback markers on AMap. */
export class AmapTrackLayer {
  private _pl: AMapPolyline[] = [];
  private _sg: string[] = [];
  private _lg: Array<number | undefined> = [];
  private _ac: AMapMarker[] = [];
  private _ap: Array<{ el: HTMLElement; lng: number; lat: number; primary: boolean; occ: boolean; legIndex?: number }> = [];
  private _zc: Array<[number, number]> = [];
  private _mk: AMapMarker | null = null;
  private _el: HTMLElement | null = null;
  private _mp: AMapMap | null = null;
  private _cl: AMapCustomLayer | null = null;
  private _cv: HTMLCanvasElement | null = null;
  private _sc: HTMLCanvasElement | null = null;
  private _rb: TrackRibbonState | null = null;
  private _as: PlaybackSample | null = null;
  private _dk = true;
  private _dr = false;
  private _rq = false;
  private _pbOn = false;

  private _syncAnchors(): void {
    for (const dot of this._ap) {
      if (dot.occ && !this._pbOn && !this._as) {
        dot.el.style.opacity = "0";
        dot.el.style.pointerEvents = "none";
        dot.el.setAttribute("data-anchor-occluded", "true");
      } else if (this._pbOn) {
        dot.el.style.opacity = dot.primary ? "0.38" : "0.26";
        dot.el.style.pointerEvents = "none";
        dot.el.removeAttribute("data-anchor-occluded");
      } else {
        dot.el.style.opacity = dot.primary ? "1" : "0.78";
        dot.el.style.pointerEvents = "auto";
        dot.el.removeAttribute("data-anchor-occluded");
      }
    }
  }

  setPlaybackActive(playing: boolean): void {
    this._pbOn = playing;
    if (this._cv) {
      this._cv.style.zIndex = playing ? "135" : "";
      this._cl?.setzIndex?.(playing ? 135 : 65);
    }
    this._syncAnchors();
    if (this._cl && this._zc.length > 0) this._sched();
  }

  setActiveLeg(primaryLegIndex: number | null): void {
    let changed = false;
    for (const dot of this._ap) {
      if (dot.legIndex === undefined) continue;
      const next = primaryLegIndex === null || dot.legIndex === primaryLegIndex;
      if (dot.primary !== next) {
        dot.primary = next;
        dot.el.setAttribute("data-anchor-primary", String(next));
        changed = true;
      }
    }
    if (changed) this._syncAnchors();
  }

  private _syncDotVis(): void {
    if (!this._el) return;
    const s = this._el.style;
    if (this._cl) {
      s.background = "transparent";
      s.borderColor = "transparent";
      s.boxShadow = "none";
    } else {
      s.background = "#03a9f4";
      s.borderColor = this._dk ? "#f8fafc" : "#fff";
      s.boxShadow = "0 0 0 4px rgba(3,169,244,.28),0 2px 8px rgba(0,0,0,.38)";
    }
  }

  private _rmCl(map: AMapMap | null): void {
    const { _cl: cl, _cv: cv } = this;
    this._cl = this._cv = this._rb = null;
    this._dr = false;
    if (cl) {
      try {
        map?.remove(cl);
      } catch {}
      try {
        cl.setMap?.(null);
      } catch {}
    }
    cv?.remove();
  }

  private _sched(): void {
    this._dr = true;
    if (this._rq) return;
    this._rq = true;
    queueMicrotask(() => {
      this._rq = false;
      if (this._dr && this._cl && this._mp) this._draw();
    });
  }

  private _draw(): void {
    this._dr = false;
    const { _cv: cv, _mp: map, _rb: rb } = this;
    const ctx = cv?.getContext("2d");
    if (!cv || !map || !rb || !ctx) return;

    const sz = map.getSize?.();
    let w = sz ? (sz.getWidth?.() ?? sz.width) : 0;
    let h = sz ? (sz.getHeight?.() ?? sz.height) : 0;
    if (w <= 1 || h <= 1) {
      const r = cv.parentElement?.getBoundingClientRect();
      w = r?.width || 1;
      h = r?.height || 1;
    }
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    const dpr = Math.min(2, (typeof window < "u" ? window.devicePixelRatio : 1) || 1);
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (cv.width !== pw || cv.height !== ph || !cv.style.width) {
      cv.width = pw;
      cv.height = ph;
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
    }
    const sc = this._sc ?? (this._sc = document.createElement("canvas"));
    if (sc.width !== pw || sc.height !== ph) {
      sc.width = pw;
      sc.height = ph;
    }
    const sCtx = sc.getContext("2d");
    if (!sCtx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pw, ph);

    const legs: HistoryTripLeg[] = rb.legs.length
      ? rb.legs
      : (rb.points?.length ?? 0) >= 2
        ? [{ index: 0, startMs: rb.points![0]!.timestampMs, endMs: rb.points!.at(-1)!.timestampMs, distanceMeters: 0, points: rb.points! }]
        : [];
    if (!legs.length) return;

    const activeTs = this._as?.timestampMs ?? rb.activeTimestampMs ?? null;
    const { primaryIdx, dimOthers } = resolvePrimaryLegIndex(legs, rb.focusedLegIndex, activeTs);
    const dk = rb.isDark;
    const primary = legs[primaryIdx]!;
    const pts = primary.points;
    if (!pts.length) return;

    const hasCtn = typeof map.lngLatToContainer === "function";
    const mapZoom = typeof map.getZoom === "function" ? map.getZoom() : 15;
    const ctr = typeof map.getCenter === "function" ? map.getCenter() : null;
    const cLng = ctr ? (ctr.getLng?.() ?? ctr.lng ?? pts[0]!.gcjLng) : pts[0]!.gcjLng;
    const cLat = ctr ? (ctr.getLat?.() ?? ctr.lat ?? pts[0]!.gcjLat) : pts[0]!.gcjLat;
    const cPx = hasCtn ? null : map.lngLatToPixel([cLng, cLat], mapZoom);
    const cX = cPx ? pxX(cPx) : 0, cY = cPx ? pxY(cPx) : 0;
    const rawProj = (lng: number, lat: number): [number, number] => {
      if (hasCtn) {
        const p = map.lngLatToContainer!([lng, lat]);
        return [pxX(p), pxY(p)];
      }
      const p = map.lngLatToPixel([lng, lat], mapZoom);
      return [w * 0.5 + pxX(p) - cX, h * 0.5 + pxY(p) - cY];
    };
    const frameProj = buildFrameProjector(rawProj, cLng, cLat, mapZoom);

    // Draw each layer at full opacity on the scratch canvas to prevent joint beads.
    const comp = (a: number, fn: (c: CanvasRenderingContext2D) => void) => {
      sCtx.setTransform(1, 0, 0, 1, 0, 0);
      sCtx.clearRect(0, 0, pw, ph);
      sCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sCtx.globalAlpha = 1;
      sCtx.lineCap = sCtx.lineJoin = "round";
      fn(sCtx);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = a;
      ctx.drawImage(sc, 0, 0);
      ctx.globalAlpha = 1;
    };

    if (legs.length > 1) {
      if (dimOthers) {
        comp(0.18, (c) => {
          c.strokeStyle = dk ? "#475569" : "#94a3b8";
          c.lineWidth = 3.2;
          for (let li = 0; li < legs.length; li += 1) {
            const lPts = legs[li]!.points;
            if (li === primaryIdx || lPts.length < 2) continue;
            c.beginPath();
            let [lx, ly] = frameProj(lPts[0]!.gcjLng, lPts[0]!.gcjLat);
            c.moveTo(lx, ly);
            for (let i = 1; i < lPts.length; i += 1) {
              const [x, y] = frameProj(lPts[i]!.gcjLng, lPts[i]!.gcjLat);
              if (i === lPts.length - 1 || hy(x - lx, y - ly) >= 1.25) {
                c.lineTo(x, y);
                lx = x;
                ly = y;
              }
            }
            c.stroke();
          }
        });
      } else {
        for (let li = 0; li < legs.length; li += 1) {
          const leg = legs[li]!;
          const lPts = leg.points;
          if (li === primaryIdx || lPts.length < 2) continue;
          const lm = getTrackMetrics(lPts, leg.anchors);
          const lSc = lPts.map((p) => frameProj(p.gcjLng, p.gcjLat));
          const lEdges = decimate(buildEdges(lSc, lm.normT, lm.simFlags));
          comp(dk ? 0.62 : 0.72, (c) => drawEdges(c, lEdges, 6.4, dk, w, h, dk ? "#0b1120" : "#fff"));
          comp(0.68, (c) => drawEdges(c, lEdges, 3.8, dk, w, h));
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawWorldChevrons(ctx, lPts, lm, lSc, frameProj, cLng, cLat, w, h, null, lm.totalM, 0.55);
        }
      }
    }

    const puck = this._as ? frameProj(this._as.gcjLng, this._as.gcjLat) : null;
    const drawPuck = () => {
      if (!puck) return;
      const [sx, sy] = puck;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "rgba(3,169,244,.28)";
      ctx.beginPath();
      ctx.arc(sx, sy, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = dk ? "#f8fafc" : "#fff";
      ctx.shadowColor = "rgba(0,0,0,.38)";
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = "#03a9f4";
      ctx.beginPath();
      ctx.arc(sx, sy, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };
    if (pts.length < 2) {
      drawPuck();
      return;
    }

    const metrics = getTrackMetrics(pts, primary.anchors);
    const { cumM, totalM, normT, simFlags } = metrics;
    const scPts = pts.map((p) => frameProj(p.gcjLng, p.gcjLat));

    const travR: Edge[] = [], upR: Edge[] = [];
    let puckArcM = activeTs === null || activeTs >= pts[pts.length - 1]!.timestampMs ? totalM : 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!, b = pts[i + 1]!;
      const [x0, y0] = scPts[i]!, [x1, y1] = scPts[i + 1]!;
      const t0 = normT[i]!, t1 = normT[i + 1]!;
      const sim = simFlags[i] === 1;
      if (activeTs === null || b.timestampMs <= activeTs) {
        travR.push([x0, y0, x1, y1, t0, t1, sim]);
        if (activeTs !== null) puckArcM = cumM[i + 1]!;
      } else if (a.timestampMs >= activeTs) {
        upR.push([x0, y0, x1, y1, t0, t1, sim]);
      } else {
        const dx = x1 - x0, dy = y1 - y0, lenSq = dx * dx + dy * dy;
        const f = puck && lenSq > 1e-6
          ? clamp(((puck[0] - x0) * dx + (puck[1] - y0) * dy) / lenSq, 0, 1)
          : (activeTs - a.timestampMs) / Math.max(1, b.timestampMs - a.timestampMs);
        const xm = x0 + dx * f, ym = y0 + dy * f, tm = t0 + (t1 - t0) * f;
        puckArcM = cumM[i]! + (cumM[i + 1]! - cumM[i]!) * f;
        travR.push([x0, y0, xm, ym, t0, tm, sim]);
        upR.push([xm, ym, x1, y1, tm, t1, sim]);
      }
    }

    const trav = decimate(travR), up = decimate(upR);
    if (up.length) comp(0.24, (c) => drawEdges(c, up, 3.6, dk, w, h));
    const simE = trav.filter((e) => e[6]), verE = trav.filter((e) => !e[6]);
    if (simE.length) {
      comp(0.22, (c) => drawEdges(c, simE, 11, dk, w, h));
      comp(0.58, (c) => drawEdges(c, simE, 4.2, dk, w, h));
    }
    if (verE.length) {
      comp(dk ? 0.84 : 0.92, (c) => drawEdges(c, verE, 8, dk, w, h, dk ? "#0b1120" : "#fff"));
      comp(0.96, (c) => drawEdges(c, verE, 5.2, dk, w, h));
    }
    if (trav.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const refLng = this._as?.gcjLng ?? cLng;
      const refLat = this._as?.gcjLat ?? cLat;
      drawWorldChevrons(ctx, pts, metrics, scPts, frameProj, refLng, refLat, w, h, activeTs, puckArcM);
    }
    if (typeof ctx.fillText === "function") {
      const hasFocusOrPlay = rb.focusedLegIndex != null || activeTs !== null;
      const sPt = hasFocusOrPlay ? pts[0]! : legs[0]!.points[0]!;
      const ePt = hasFocusOrPlay ? pts[pts.length - 1]! : legs[legs.length - 1]!.points.at(-1)!;
      const [sx0, sy0] = frameProj(sPt.gcjLng, sPt.gcjLat);
      const [sx1, sy1] = frameProj(ePt.gcjLng, ePt.gcjLat);
      const zPts = !this._pbOn && this._zc.length > 0 ? this._zc.map(([lng, lat]) => frameProj(lng, lat)) : [];
      const nudge = (sx: number, sy: number): [number, number] => {
        let bx = sx;
        let by = sy;
        for (const [zx, zy] of zPts) {
          const dx = bx - zx;
          const dy = by - zy;
          const d = hy(dx, dy);
          if (d < 24) {
            bx += d < 1 ? 22 : (dx / d) * 22;
            by += d < 1 ? 14 : (dy / d) * 22;
          }
        }
        return [bx, by];
      };
      const [bx0, by0] = nudge(sx0, sy0);
      const [bx1, by1] = nudge(sx1, sy1);
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = "700 10px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const leader = (sx: number, sy: number, bx: number, by: number) => {
        if (hy(bx - sx, by - sy) <= 2) return;
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 1.5;
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.globalAlpha = 1;
      };
      const badge = (x: number, y: number, fill: string, label: string, pill: boolean) => {
        ctx.beginPath();
        if (pill) {
          ctx.arc(x - 7, y, 9, Math.PI * 0.5, Math.PI * 1.5);
          ctx.arc(x + 7, y, 9, -Math.PI * 0.5, Math.PI * 0.5);
          ctx.closePath();
        } else {
          ctx.arc(x, y, 9, 0, Math.PI * 2);
        }
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = "#fff";
        ctx.fillText(label, x, y + 0.5);
      };
      if (hy(bx1 - bx0, by1 - by0) < 22) {
        const mx = (bx0 + bx1) * 0.5;
        const my = (by0 + by1) * 0.5;
        leader(sx0, sy0, mx, my);
        badge(mx, my, "#0f172a", "起·终", true);
      } else {
        leader(sx0, sy0, bx0, by0);
        leader(sx1, sy1, bx1, by1);
        badge(bx0, by0, "#10b981", "起", false);
        badge(bx1, by1, "#6366f1", "终", false);
      }
      ctx.restore();
    }
    drawPuck();
  }

  setTrack(
    amap: AMapNamespace | null,
    map: AMapMap | null,
    segments: TrackSegment[],
    anchors?: TrackAnchorInput[],
    isDark = true,
    onAnchorClick?: (point: HistoryTrackPoint) => void,
    ribbon?: TrackRibbonState,
  ): void {
    if (this._mp && this._mp !== map) this.clear(this._mp);
    const target = map ?? this._mp;
    this._rmCl(target);
    rmOverlay(target, this._pl);
    rmOverlay(target, this._ac);
    this._pl = [];
    this._sg = [];
    this._lg = [];
    this._ac = [];
    this._ap = [];
    this._zc = [];
    this._dk = isDark;
    const useCanvas = Boolean(
      amap
      && map
      && typeof amap.CustomLayer === "function"
      && ribbon
      && (ribbon.legs.length > 0 || (ribbon.points?.length ?? 0) >= 2),
    );
    if (!amap || !map || !segments.length || (!useCanvas && typeof amap.Polyline !== "function")) {
      this._syncDotVis();
      return;
    }
    this._mp = map;
    if (useCanvas && ribbon) {
      this._rb = ribbon;
      if (typeof amap.Polyline === "function") {
        const legList = ribbon.legs.length > 0
          ? ribbon.legs.map((l) => ({ index: l.index, points: l.points }))
          : [{ index: 0, points: ribbon.points! }];
        for (const leg of legList) {
          if (leg.points.length < 2) continue;
          this._pl.push(
            new amap.Polyline({
              path: leg.points.map((p) => [p.gcjLng, p.gcjLat]),
              strokeOpacity: 0,
              strokeWeight: 1,
              isOutline: false,
              showDir: false,
              clickable: false,
              bubble: true,
              zIndex: 1,
              extData: "track:leg-bounds",
            }),
          );
          this._lg.push(leg.index);
        }
        if (this._pl.length) map.add(this._pl);
      }
      const zIndex = this._pbOn ? 135 : 65;
      const cv = document.createElement("canvas");
      cv.setAttribute("data-track-canvas", "true");
      const cl = new amap.CustomLayer!(cv, { zIndex, zooms: [2, 22], alwaysRender: true });
      if (this._pbOn) {
        cv.style.zIndex = "135";
      }
      cl.render = () => this._draw();
      this._cv = cv;
      this._cl = cl;
      map.add(cl);
      this._draw();
    } else if (typeof amap.Polyline === "function") {
      for (const s of segments) {
        if (s.path.length >= 2) {
          const opts = segOpts(s);
          this._pl.push(new amap.Polyline({ path: s.path, ...opts, lineJoin: "round", lineCap: "round", extData: "track:segment" }));
          this._lg.push(s.legIndex);
          this._sg.push(optSig(opts));
        }
      }
      if (this._pl.length) map.add(this._pl);
    }
    this._syncDotVis();
    if (typeof amap.Marker === "function" && anchors && anchors.length > 0) {
      for (const { point, primary, legIndex } of selectAnchorDots(anchors)) {
        const content = buildAnchorDot(point, primary, isDark);
        let fireAt = -Infinity;
        const fire = onAnchorClick
          ? () => {
              const now = Date.now();
              if (now - fireAt < 50) {
                return;
              }
              fireAt = now;
              onAnchorClick(point);
            }
          : null;
        if (fire) {
          content.addEventListener("click", (ev) => {
            ev.stopPropagation();
            fire();
          });
        }
        const marker = new amap.Marker({
          position: [point.gcjLng, point.gcjLat],
          content,
          anchor: "center",
          zIndex: primary ? 92 : 86,
          extData: "track:anchor",
          clickable: Boolean(fire),
          title: content.title,
        });
        if (fire) {
          marker.on?.("click", fire);
        }
        this._ac.push(marker);
        this._ap.push({ el: content, lng: point.gcjLng, lat: point.gcjLat, primary, occ: false, legIndex });
      }
      if (this._ac.length) map.add(this._ac);
      if (this._ap.length) this._syncAnchors();
    }
  }

  syncZoneClearance(map: AMapMap | null, zoneCenters: ReadonlyArray<[number, number]>): void {
    const prev = this._zc;
    if (prev.length !== zoneCenters.length || zoneCenters.some((z, i) => prev[i]![0] !== z[0] || prev[i]![1] !== z[1])) {
      this._zc = zoneCenters.map(([lng, lat]) => [lng, lat]);
      if (this._cl) this._sched();
    }
    if (!map || this._ap.length === 0) return;
    const hasCtn = typeof map.lngLatToContainer === "function";
    const hasPx = typeof map.lngLatToPixel === "function";
    if (!hasCtn && !hasPx) {
      this._syncAnchors();
      return;
    }
    const z = hasCtn ? 0 : map.getZoom();
    const proj = (lng: number, lat: number): { x: number; y: number } => {
      const p = hasCtn ? map.lngLatToContainer!([lng, lat]) : map.lngLatToPixel([lng, lat], z);
      return { x: pxX(p), y: pxY(p) };
    };
    const zPts = zoneCenters.map(([lng, lat]) => proj(lng, lat));
    for (const dot of this._ap) {
      const dPt = proj(dot.lng, dot.lat);
      dot.occ = zPts.some((zp) => hy(dPt.x - zp.x, dPt.y - zp.y) < 22);
    }
    this._syncAnchors();
  }

  updateSegmentStyles(segments: TrackSegment[], ribbon?: TrackRibbonState): void {
    if (this._cl) {
      if (ribbon) this._rb = ribbon;
      this._sched();
      return;
    }
    if (this._pl.length !== segments.length) {
      return;
    }
    segments.forEach((s, i) => {
      const opts = segOpts(s);
      const sig = optSig(opts);
      if (this._sg[i] !== sig) {
        this._sg[i] = sig;
        this._pl[i]?.setOptions?.(opts);
      }
    });
  }

  getPolylinesForLeg(legIndex: number): AMapPolyline[] {
    return this._pl.filter((_, i) => this._lg[i] === legIndex);
  }

  setPlaybackSample(amap: AMapNamespace | null, map: AMapMap | null, sample: PlaybackSample | null, options?: PlaybackMarkerOptions): void {
    if (this._mp && map && this._mp !== map) this.clear(this._mp);
    const prevTs = this._as?.timestampMs ?? null;
    const prevLng = this._as?.gcjLng ?? null;
    const prevLat = this._as?.gcjLat ?? null;
    const hadSample = this._as !== null;
    this._as = sample;
    if (hadSample !== (sample !== null)) this._syncAnchors();
    if (options?.isDark !== undefined) this._dk = options.isDark;
    if (!sample) {
      rmOverlay(map ?? this._mp, this._mk);
      this._mk = this._el = null;
      if (this._cl && prevTs !== null) this._sched();
      return;
    }
    if (!amap || !map) return;
    this._mp = map;
    if (this._cl && (prevTs !== sample.timestampMs || prevLng !== sample.gcjLng || prevLat !== sample.gcjLat)) this._sched();
    if (this._mk) {
      this._mk.setPosition([sample.gcjLng, sample.gcjLat]);
      if (this._el && options?.label) this._el.title = options.label;
      this._syncDotVis();
      return;
    }
    const content = buildDot({ ...options, isDark: this._dk });
    map.add((this._mk = new amap.Marker({ position: [sample.gcjLng, sample.gcjLat], content, anchor: "center", zIndex: 180, extData: "track:playback", clickable: false, title: options?.label })));
    this._el = content;
    this._syncDotVis();
  }

  clear(map: AMapMap | null): void {
    const t = map ?? this._mp;
    this._rmCl(t);
    rmOverlay(t, this._pl);
    rmOverlay(t, this._ac);
    rmOverlay(t, this._mk);
    this._pl = [];
    this._sg = [];
    this._lg = [];
    this._ac = [];
    this._ap = [];
    this._zc = [];
    this._sc = null;
    this._as = null;
    this._pbOn = false;
    this._mk = this._el = this._mp = null;
  }
}
