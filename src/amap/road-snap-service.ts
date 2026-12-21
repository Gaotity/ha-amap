import { DEFAULT_DAILY_ROAD_SNAP_CAP, MAX_DAILY_ROAD_SNAP_CAP } from "../config/schema";
import type { HistoryTrackPoint, HistoryTripLeg } from "../data/history";
import { haversineDistanceMeters, outOfChina } from "../geo/coord-transform";
import { fitCentripetalTrack, mkTrackPt, planeScale, ptDist, segDist } from "../geo/spline";
import type { AMapGraspRoadPoint, AMapNamespace } from "../types/amap";
import { GeocoderDailyBudget, type GeocoderBudgetStatus, type GeocoderErrorInfo, type StorageLike } from "./geocoder-budget";
import { loadAllowedPlugins } from "./plugin-allowlist";
import { PersistentLruCache, SerialQuotaQueue, defaultStorage, toQuotaErrorPayload } from "./quota-cache";

export const ROAD_SNAP_CACHE_STORAGE_KEY = "ha-amap-card:road-snap-cache:v1";
export const ROAD_SNAP_BUDGET_STORAGE_KEY = "ha-amap-card:road-snap-budget:v1";
export const ROAD_SNAP_CACHE_TTL_MS = 86_400_000;
export const ROAD_SNAP_CACHE_MAX_ENTRIES = 80;
export const ROAD_SNAP_MIN_INTERVAL_MS = 220;
export const ROAD_SNAP_TIMEOUT_MS = 10_000;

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
}

type Coord = [number, number];
type DoneFn = (c: Coord[], err: GeocoderErrorInfo | string | null) => void;
type ReqFn = (key: string, plugin: "AMap.Driving" | "AMap.Walking" | "AMap.GraspRoad", exec: (done: DoneFn) => void) => Promise<Coord[]>;
const ll = (p: HistoryTrackPoint): Coord => [p.gcjLng, p.gcjLat];
const pDist = (a: Coord, b: Coord) => haversineDistanceMeters(a[0], a[1], b[0], b[1]);
const pathDist = (c: Coord[]) => c.reduce((s, p, i) => (i ? s + pDist(c[i - 1]!, p) : 0), 0);
const roundPts = (c: Coord[]): Coord[] => c.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]);
const cacheKey = (m: string, a: HistoryTrackPoint[]) => `${m}:${a.map((p) => `${p.gcjLng.toFixed(4)},${p.gcjLat.toFixed(4)}`).join(";")}`;
const routeCb = (done: DoneFn) => (st: string, res: unknown) =>
  done(st === "complete" ? extractRoute(res) : [], st === "complete" ? null : toQuotaErrorPayload(st, res));

interface RouteCandidate {
  coords: Coord[];
  distanceM: number;
  durationS: number;
}

function rdp(pts: HistoryTrackPoint[], eps: number): HistoryTrackPoint[] {
  if (pts.length <= 2) {
    return pts.slice();
  }
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  const mLat = 111_320;
  const mLng = planeScale(a.gcjLat);
  const bx = (b.gcjLng - a.gcjLng) * mLng;
  const by = (b.gcjLat - a.gcjLat) * mLat;
  let maxD = 0;
  let maxI = 0;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = segDist((pts[i]!.gcjLng - a.gcjLng) * mLng, (pts[i]!.gcjLat - a.gcjLat) * mLat, 0, 0, bx, by);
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

function projectPts(anchors: HistoryTrackPoint[], coords: Coord[]): HistoryTrackPoint[] {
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
    return mkTrackPt(Math.round(l.timestampMs + (r.timestampMs - l.timestampMs) * f), lng, lat, f >= 1 ? r : l);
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
  const kmh = (d * 3.6) / (dt / 1000);
  if (kmh >= 1 && kmh < 7.5 && d <= 800 && dt <= 480_000) {
    return "walking";
  }
  return kmh >= 7.5 && kmh <= 135 && d <= 8500 && dt <= 900_000 ? "driving" : null;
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
  for (let i = 1; i < anchors.length; i += 1) {
    maxStep = Math.max(maxStep, pDist(ll(anchors[i - 1]!), ll(anchors[i]!)));
  }
  const sparse = maxStep > 1800;
  if (sparse ? ratio < 0.78 || ratio > 1.58 : ratio < 0.8 || ratio > 1.38) {
    return false;
  }
  const lng0 = anchors[0]!.gcjLng;
  const lat0 = anchors[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const xy = (x: number, y: number): Coord => [(x - lng0) * mLng, (y - lat0) * 111_320];
  const aXY = anchors.map((p) => xy(p.gcjLng, p.gcjLat));
  const sXY = snapped.map(([lng, lat]) => xy(lng, lat));
  const maxAnchorToSnap = sparse ? Math.max(maxCrossM, 200) : maxCrossM;
  const maxSnapToAnchor = sparse ? Math.min(1800, Math.max(maxCrossM, maxStep * 0.44)) : maxCrossM;
  return (
    sXY.every(([px, py]) => minDistToPoly(px, py, aXY) <= maxSnapToAnchor) &&
    aXY.every(([px, py]) => minDistToPoly(px, py, sXY) <= maxAnchorToSnap)
  );
}

function pickBestRoute(rawCh: HistoryTrackPoint[], candidates: RouteCandidate[], maxCrossM: number): Coord[] {
  const valid = candidates.filter((cand) => passesFidelityGate(rawCh, cand.coords, maxCrossM));
  if (valid.length === 0) {
    return [];
  }
  const lng0 = rawCh[0]!.gcjLng;
  const lat0 = rawCh[0]!.gcjLat;
  const mLng = planeScale(lat0);
  const xy = (x: number, y: number): Coord => [(x - lng0) * mLng, (y - lat0) * 111_320];
  const aXY = rawCh.map((p) => xy(p.gcjLng, p.gcjLat));
  const obsDurationS = (rawCh[rawCh.length - 1]!.timestampMs - rawCh[0]!.timestampMs) / 1000;
  const rawDist = Math.max(1, pathDist(rawCh.map(ll)));
  let bestCoords: Coord[] = [];
  let bestScore = Infinity;
  for (const cand of valid) {
    const sXY = cand.coords.map(([lng, lat]) => xy(lng, lat));
    let sumSq = 0;
    for (const [px, py] of aXY) {
      const d = minDistToPoly(px, py, sXY);
      sumSq += d * d;
    }
    const rms = Math.sqrt(sumSq / aXY.length);
    const timePenalty = cand.durationS > 0 && obsDurationS > 0 ? 35 * Math.abs(Math.log(cand.durationS / obsDurationS)) : 0;
    const lenPenalty = 20 * Math.abs(pathDist(cand.coords) / rawDist - 1.12);
    const score = rms + timePenalty + lenPenalty;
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

async function runDrive(amap: AMapNamespace, raw: HistoryTrackPoint[], req: ReqFn): Promise<HistoryTrackPoint[] | null> {
  const s = capPts(rdp(raw, 40), 35);
  if (s.length < 2) {
    return null;
  }
  const out: HistoryTrackPoint[] = [];
  let matched = false;
  for (const ch of s.length <= 18 ? [s] : [s.slice(0, 18), s.slice(17)]) {
    const i0 = Math.max(0, raw.indexOf(ch[0]!));
    const i1 = raw.indexOf(ch[ch.length - 1]!, i0);
    const rawCh = i1 > i0 ? raw.slice(i0, i1 + 1) : ch;
    const c = await req(cacheKey("driving5", ch), "AMap.Driving", (done) =>
      typeof amap.Driving === "function"
        ? new amap.Driving({ policy: amap.DrivingPolicy?.MULTI_POLICIES ?? 5, hideMarkers: true }).search(
            ll(ch[0]!),
            ll(ch[ch.length - 1]!),
            { waypoints: ch.slice(1, -1).map(ll) },
            (st, res) =>
              done(
                st === "complete" ? pickBestRoute(rawCh, extractCandidates(res), 220) : [],
                st === "complete" ? null : toQuotaErrorPayload(st, res),
              ),
          )
        : done([], null),
    );
    const ok = passesFidelityGate(rawCh, c, 220);
    matched ||= ok;
    const pts = ok ? projectPts(rawCh, c) : fitCentripetalTrack(rawCh);
    out.push(...(out.length ? pts.slice(1) : pts));
  }
  return matched && out.length >= 2 ? out : null;
}

async function snapLeg(amap: AMapNamespace, leg: HistoryTripLeg, active: () => boolean, req: ReqFn): Promise<HistoryTrackPoint[] | null> {
  const anchors = leg.anchors ?? leg.points;
  const n = anchors.length;
  if (n < 2) {
    return null;
  }
  const spline = leg.anchors ? leg.points : fitCentripetalTrack(anchors);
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
        fitted = passesFidelityGate(sub, wc, 120) ? projectPts(sub, wc) : null;
      } else {
        const gc = isDenseGrasp(sub) ? await runGrasp(amap, sub, req) : [];
        fitted = passesFidelityGate(sub, gc, 220) ? projectPts(sub, gc) : await runDrive(amap, sub, req);
      }
    }
    changed ||= fitted !== null;
    for (const p of fitted ?? spline.slice(idx[s]!, idx[e]! + 1)) {
      if (!out.length || !samePt(out[out.length - 1]!, p)) {
        out.push(p);
      }
    }
  }
  return changed ? out : null;
}

/** Fits sparse legs with splines and matches dense corridors to AMap roads. */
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
    const { amap, enableRoadSnap, legs } = input;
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
      const pts = await snapLeg(amap, leg, () => epoch === this._q.epoch, req);
      if (epoch !== this._q.epoch) {
        return legs;
      }
      out.push(pts ? { ...leg, anchors: leg.anchors ?? leg.points, points: pts } : leg);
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
