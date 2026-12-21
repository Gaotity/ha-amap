import { describe, expect, it, vi } from "vitest";
import { GeocoderDailyBudget, type StorageLike } from "../../src/amap/geocoder-budget";
import {
  passesFidelityGate,
  ROAD_SNAP_BUDGET_STORAGE_KEY,
  ROAD_SNAP_CACHE_STORAGE_KEY,
  RoadSnapService,
} from "../../src/amap/road-snap-service";
import { cleanTrackPoints, splitTrackIntoLegs, type HistoryTrackPoint, type HistoryTripLeg } from "../../src/data/history";
import { haversineDistanceMeters } from "../../src/geo/coord-transform";
import { fitCentripetalTrack, isBlackoutGap } from "../../src/geo/spline";
import type { AMapNamespace } from "../../src/types/amap";

function memStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function pt(
  ts: number,
  lng: number,
  lat: number,
  extra: Partial<HistoryTrackPoint> = {},
): HistoryTrackPoint {
  return {
    timestampMs: ts,
    rawLng: lng,
    rawLat: lat,
    gcjLng: lng,
    gcjLat: lat,
    wgsLng: lng,
    wgsLat: lat,
    state: "not_home",
    zoneId: null,
    zoneLabel: null,
    ...extra,
  };
}

function createRoadMock(
  opts: {
    failGrasp?: boolean;
    detour?: boolean;
    errCode?: string;
    drivingPolicyValue?: number;
    drivingPath?: (pts: [number, number][]) => [number, number][];
    drivingRoutes?: (
      pts: [number, number][],
    ) => Array<{ distance?: number; time?: number; path: [number, number][] }>;
    walkingPath?: (a: [number, number], b: [number, number]) => [number, number][];
  } = {},
) {
  const drivingCalls: Array<{
    origin: unknown;
    dest: unknown;
    waypoints: unknown[];
    policy: number | undefined;
  }> = [];
  const walkingCalls: Array<{ origin: unknown; dest: unknown }> = [];
  const graspCalls: number[] = [];

  const curveSteps = (a: [number, number], b: [number, number]) => {
    const mid: [number, number] = opts.detour
      ? [(a[0] + b[0]) / 2 + 0.5, (a[1] + b[1]) / 2 + 0.5]
      : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 0.0005];
    return { routes: [{ steps: [{ path: [a, mid, b] }] }] };
  };

  class Driving {
    private readonly _policy: number | undefined;
    constructor(ctorOpts?: { policy?: number; hideMarkers?: boolean }) {
      this._policy = ctorOpts?.policy;
    }
    search(
      origin: [number, number],
      dest: [number, number],
      searchOpts: { waypoints?: [number, number][] },
      cb: (s: string, r: unknown) => void,
    ) {
      const waypoints = searchOpts.waypoints ?? [];
      drivingCalls.push({ origin, dest, waypoints, policy: this._policy });
      if (opts.errCode) {
        cb("error", { infocode: opts.errCode, info: "DAILY_QUERY_OVER_LIMIT" });
        return;
      }
      if (opts.drivingRoutes) {
        cb("complete", {
          routes: opts.drivingRoutes([origin, ...waypoints, dest]).map((r) => ({
            distance: r.distance,
            time: r.time,
            steps: [{ path: r.path }],
          })),
        });
        return;
      }
      if (opts.drivingPath) {
        cb("complete", { routes: [{ steps: [{ path: opts.drivingPath([origin, ...waypoints, dest]) }] }] });
        return;
      }
      if (opts.detour) {
        cb("complete", curveSteps(origin, dest));
        return;
      }
      const chain = [origin, ...waypoints, dest];
      const path: [number, number][] = [chain[0]!];
      for (let i = 1; i < chain.length; i += 1) {
        const a = chain[i - 1]!;
        const b = chain[i]!;
        path.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 0.0004], b);
      }
      cb("complete", { routes: [{ steps: [{ path }] }] });
    }
  }
  class Walking {
    search(origin: [number, number], dest: [number, number], cb: (s: string, r: unknown) => void) {
      walkingCalls.push({ origin, dest });
      if (opts.walkingPath) {
        cb("complete", { routes: [{ steps: [{ path: opts.walkingPath(origin, dest) }] }] });
        return;
      }
      cb("complete", curveSteps(origin, dest));
    }
  }
  class GraspRoad {
    driving(pts: Array<{ x: number; y: number }>, cb: (err: unknown, r: unknown) => void) {
      graspCalls.push(pts.length);
      if (opts.failGrasp) {
        cb("grasp_error", null);
        return;
      }
      cb(null, { data: { points: pts.map((p) => ({ x: p.x, y: p.y + 0.0005 })) } });
    }
  }

  const amap = {
    Driving,
    ...(opts.drivingPolicyValue !== undefined
      ? { DrivingPolicy: { MULTI_POLICIES: opts.drivingPolicyValue } }
      : {}),
    Walking,
    GraspRoad,
    plugin: vi.fn((_p: string | string[], cb: () => void) => cb()),
  } as unknown as AMapNamespace;

  return { amap, drivingCalls, walkingCalls, graspCalls };
}

describe("track cleaning and trip-leg splitting", () => {
  it("removes coarse cellular jumps and V-spikes while preserving endpoints", () => {
    const t0 = 1_700_000_000_000;
    const raw = [
      pt(t0, 116.3, 39.9, { gpsAccuracy: 15 }),
      // Coarse cell jump (>160m accuracy) flanked by accurate points.
      pt(t0 + 60_000, 116.32, 39.92, { gpsAccuracy: 450 }),
      pt(t0 + 120_000, 116.3005, 39.9005, { gpsAccuracy: 20 }),
      // Single-point V-spike ping-pong (>350m out and back inside 10 min).
      pt(t0 + 180_000, 116.31, 39.91, { gpsAccuracy: 25 }),
      pt(t0 + 240_000, 116.3008, 39.9008, { gpsAccuracy: 20 }),
    ];
    const cleaned = cleanTrackPoints(raw);
    expect(cleaned).toHaveLength(3);
    expect(cleaned[0]!.timestampMs).toBe(t0);
    expect(cleaned[1]!.timestampMs).toBe(t0 + 120_000);
    expect(cleaned[2]!.timestampMs).toBe(t0 + 240_000);
  });

  it("splits multi-trip histories across multi-point dwells and single-point zone dwells", () => {
    const t0 = 1_700_000_000_000;
    const pts: HistoryTrackPoint[] = [
      // Dwell at home (10 min).
      pt(t0, 116.3, 39.9, { zoneId: "zone.home", state: "home" }),
      pt(t0 + 600_000, 116.3001, 39.9001, { zoneId: "zone.home", state: "home" }),
      // Leg 0: moving east.
      pt(t0 + 900_000, 116.32, 39.9),
      pt(t0 + 1_200_000, 116.34, 39.9, { zoneId: "zone.work", state: "Work" }),
      // Dwell at work (30 min, multi-point).
      pt(t0 + 3_000_000, 116.3401, 39.9001, { zoneId: "zone.work", state: "Work" }),
      // Leg 1: return west.
      pt(t0 + 3_300_000, 116.31, 39.9),
      pt(t0 + 3_600_000, 116.3, 39.9, { zoneId: "zone.home", state: "home" }),
    ];
    const legs = splitTrackIntoLegs(pts);
    expect(legs).toHaveLength(2);
    expect(legs[0]!.distanceMeters).toBeGreaterThan(2500);
    expect(legs[1]!.distanceMeters).toBeGreaterThan(2500);
    expect(legs[0]!.points[0]!.zoneId).toBe("zone.home");
    expect(legs[1]!.points[0]!.zoneId).toBe("zone.work");
    expect(legs[0]!.anchors?.length).toBeGreaterThanOrEqual(2);
    expect(legs[0]!.points.length).toBeGreaterThanOrEqual(legs[0]!.anchors!.length);
  });
});

describe("fitCentripetalTrack", () => {
  const mLng = 111_320 * Math.cos((39.9 * Math.PI) / 180);
  const mLat = 111_320;
  const fromM = (ts: number, x: number, y: number) => pt(ts, 116.3 + x / mLng, 39.9 + y / mLat);

  it("keeps exact knots, subdivides uneven chords smoothly, and damps U-turns", () => {
    const t0 = 1_700_000_000_000;
    // Uneven chords: 100 m east, 2000 m north, 120 m east.
    const uneven = [
      fromM(t0, 0, 0),
      fromM(t0 + 20_000, 100, 0),
      fromM(t0 + 200_000, 100, 2000),
      fromM(t0 + 220_000, 220, 2000),
    ];
    const fitted = fitCentripetalTrack(uneven);
    const knotIdx = uneven.map((k) => fitted.indexOf(k));
    expect(knotIdx.every((idx) => idx >= 0)).toBe(true);
    expect(knotIdx[0]).toBe(0);
    expect(knotIdx[3]).toBe(fitted.length - 1);
    // Chord 0 (100 m): 2 interior vertices. Chord 1 (2000 m): 8. Chord 2 (120 m): 2.
    expect(knotIdx[1]! - knotIdx[0]! - 1).toBe(2);
    expect(knotIdx[2]! - knotIdx[1]! - 1).toBe(8);
    expect(knotIdx[3]! - knotIdx[2]! - 1).toBe(2);
    // Timestamps increase monotonically.
    for (let i = 1; i < fitted.length; i += 1) {
      expect(fitted[i]!.timestampMs).toBeGreaterThanOrEqual(fitted[i - 1]!.timestampMs);
    }
    // Tangent damping bounds sideways bulge on the 100 m -> 2000 m corner.
    const chord1Pts = fitted.slice(knotIdx[1]! + 1, knotIdx[2]!);
    for (const p of chord1Pts) {
      const dx = (p.gcjLng - 116.3) * mLng - 100;
      expect(Math.abs(dx)).toBeLessThan(15);
    }

    // Sharp U-turn (>135 deg reversal) stays bounded near the turn vertex.
    const uturn = [
      fromM(t0, 0, 0),
      fromM(t0 + 60_000, 500, 0),
      fromM(t0 + 120_000, 10, 30),
      fromM(t0 + 180_000, -400, 30),
    ];
    const uFitted = fitCentripetalTrack(uturn);
    expect(uturn.every((k) => uFitted.includes(k))).toBe(true);
    const maxX = Math.max(...uFitted.map((p) => (p.gcjLng - 116.3) * mLng));
    expect(maxX).toBeLessThan(540);
  });

  it("keeps long blackout gaps (>3.5 km and >8 min) un-subdivided", () => {
    const t0 = 1_700_000_000_000;
    const pts = [
      fromM(t0, 0, 0),
      fromM(t0 + 60_000, 400, 0),
      fromM(t0 + 21 * 60_000, 5400, 0),
      fromM(t0 + 22 * 60_000, 5800, 200),
    ];
    expect(isBlackoutGap(pts[1]!, pts[2]!)).toBe(true);
    const fitted = fitCentripetalTrack(pts);
    const i1 = fitted.indexOf(pts[1]!);
    const i2 = fitted.indexOf(pts[2]!);
    expect(i1).toBeGreaterThan(0);
    expect(i2 - i1).toBe(1);
    // Neighbor chord stays straight without curve bulge from the blackout gap.
    for (const p of fitted.slice(1, i1)) {
      const y = (p.gcjLat - 39.9) * mLat;
      expect(Math.abs(y)).toBeLessThan(1);
    }
  });
});

describe("RoadSnapService", () => {
  it("routes eligible walking and dense driving legs, falls back on GraspRoad error, and skips sparse or fast legs", async () => {
    const storage = memStorage();
    const t0 = 1_700_000_000_000;

    // 1. Pedestrian corridor (3 points, ~370 m and 5 min per step => ~4.4 km/h).
    const walkPts = [
      pt(t0, 116.39, 39.9),
      pt(t0 + 5 * 60_000, 116.3943, 39.9),
      pt(t0 + 10 * 60_000, 116.3986, 39.9),
    ];
    const walkLeg: HistoryTripLeg = {
      index: 0,
      startMs: walkPts[0]!.timestampMs,
      endMs: walkPts[2]!.timestampMs,
      distanceMeters: haversineDistanceMeters(116.39, 39.9, 116.3986, 39.9),
      anchors: walkPts,
      points: fitCentripetalTrack(walkPts),
    };
    const mock1 = createRoadMock();
    const svc1 = new RoadSnapService({ storage, minIntervalMs: 0, now: () => t0 });
    const resWalk = await svc1.snapLegs({ legs: [walkLeg], enableRoadSnap: true, amap: mock1.amap });
    expect(mock1.walkingCalls.length).toBeGreaterThanOrEqual(1);
    expect(mock1.drivingCalls).toHaveLength(0);
    expect(resWalk[0]!.points.length).toBeGreaterThan(2);

    // 2. Dense driving leg (6 points, 20 s spacing, ~171 m steps => ~31 km/h) uses GraspRoad.
    const graspPts = Array.from({ length: 6 }, (_, i) => pt(t0 + i * 20_000, 116.39 + i * 0.002, 39.9));
    const graspLeg: HistoryTripLeg = {
      index: 0,
      startMs: graspPts[0]!.timestampMs,
      endMs: graspPts[5]!.timestampMs,
      distanceMeters: 855,
      anchors: graspPts,
      points: fitCentripetalTrack(graspPts),
    };
    const resGrasp = await svc1.snapLegs({ legs: [graspLeg], enableRoadSnap: true, amap: mock1.amap });
    expect(mock1.graspCalls).toHaveLength(1);
    expect(resGrasp[0]!.points[0]!.gcjLat).toBeCloseTo(39.9005, 4);

    // 3. GraspRoad error falls back to Driving.
    const mockFail = createRoadMock({ failGrasp: true });
    const svc2 = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    await svc2.snapLegs({ legs: [graspLeg], enableRoadSnap: true, amap: mockFail.amap });
    expect(mockFail.graspCalls).toHaveLength(1);
    expect(mockFail.drivingCalls).toHaveLength(1);

    // 4. High-speed leg (>130 km/h) bypasses AMap APIs.
    const fastLeg: HistoryTripLeg = {
      index: 0,
      startMs: t0,
      endMs: t0 + 10 * 60_000,
      distanceMeters: 50_000,
      points: [pt(t0, 116.39, 39.9), pt(t0 + 10 * 60_000, 116.95, 39.9)],
    };
    const mockFast = createRoadMock();
    const resFast = await svc2.snapLegs({ legs: [fastLeg], enableRoadSnap: true, amap: mockFast.amap });
    expect(mockFast.drivingCalls).toHaveLength(0);
    expect(mockFast.walkingCalls).toHaveLength(0);
    expect(resFast[0]!.points).toEqual(fastLeg.points);

    // 5. Sparse 5 km / 25 min gaps make 0 AMap calls and keep the spline.
    const sparseGapPts = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 25 * 60_000, 116.3585, 39.9),
      pt(t0 + 50 * 60_000, 116.417, 39.9),
    ];
    const sparseGapLeg: HistoryTripLeg = {
      index: 0,
      startMs: sparseGapPts[0]!.timestampMs,
      endMs: sparseGapPts[2]!.timestampMs,
      distanceMeters: 10_000,
      anchors: sparseGapPts,
      points: fitCentripetalTrack(sparseGapPts),
    };
    const mockSparse = createRoadMock();
    const resSparse = await svc2.snapLegs({ legs: [sparseGapLeg], enableRoadSnap: true, amap: mockSparse.amap });
    expect(mockSparse.drivingCalls).toHaveLength(0);
    expect(mockSparse.walkingCalls).toHaveLength(0);
    expect(mockSparse.graspCalls).toHaveLength(0);
    expect(resSparse[0]!.points).toBe(sparseGapLeg.points);
  });

  it("splices eligible corridors around sparse blackout gaps without spanning the gap", async () => {
    const t0 = 1_700_000_000_000;
    const raw = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 120_000, 116.312, 39.9),
      // 5 km / 25 min unobserved gap.
      pt(t0 + 27 * 60_000, 116.3705, 39.9),
      pt(t0 + 29 * 60_000, 116.3825, 39.9),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: raw[0]!.timestampMs,
      endMs: raw[3]!.timestampMs,
      distanceMeters: 7050,
      anchors: raw,
      points: fitCentripetalTrack(raw),
    };
    const mock = createRoadMock();
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(2);
    expect(res!.anchors).toEqual(raw);
    expect(res!.points.length).toBeGreaterThan(raw.length);
  });

  it("caps Driving waypoints to <= 16, enforces fidelity gates, reuses LRU cache, and locks on 10003", async () => {
    const storage = memStorage();
    const t0 = 1_700_000_000_000;
    const densePts = Array.from({ length: 24 }, (_, i) =>
      pt(t0 + i * 90_000, 116.3 + i * 0.01, 39.9 + (i % 2 === 0 ? 0 : 0.008)),
    );
    const drivingLeg: HistoryTripLeg = {
      index: 0,
      startMs: densePts[0]!.timestampMs,
      endMs: densePts[23]!.timestampMs,
      distanceMeters: 28_000,
      anchors: densePts,
      points: fitCentripetalTrack(densePts),
    };

    const mock = createRoadMock();
    const svc = new RoadSnapService({ storage, minIntervalMs: 0, now: () => t0 });
    const first = await svc.snapLegs({ legs: [drivingLeg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls.length).toBeGreaterThanOrEqual(1);
    for (const c of mock.drivingCalls) {
      expect(c.waypoints.length).toBeLessThanOrEqual(16);
    }
    expect(first[0]!.points.length).toBeGreaterThan(2);
    expect(storage.data.has(ROAD_SNAP_CACHE_STORAGE_KEY)).toBe(true);

    // Reloaded service hits localStorage cache with 0 repeat calls.
    const callsBefore = mock.drivingCalls.length;
    const svcReload = new RoadSnapService({ storage, minIntervalMs: 0, now: () => t0 + 60_000 });
    await svcReload.snapLegs({ legs: [drivingLeg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(callsBefore);

    // Fidelity gate rejects cross-track > 220 m even when ratio is <= 1.38.
    const twoStepPts = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 120_000, 116.314, 39.9),
      pt(t0 + 240_000, 116.328, 39.9),
    ];
    const twoStepLeg: HistoryTripLeg = {
      index: 0,
      startMs: twoStepPts[0]!.timestampMs,
      endMs: twoStepPts[2]!.timestampMs,
      distanceMeters: 2400,
      anchors: twoStepPts,
      points: fitCentripetalTrack(twoStepPts),
    };
    const crossTrackMock = createRoadMock({
      drivingPath: () => [
        [116.3, 39.9],
        [116.3, 39.9024],
        [116.328, 39.9024],
        [116.328, 39.9],
      ],
    });
    const svcCross = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const resCross = await svcCross.snapLegs({ legs: [twoStepLeg], enableRoadSnap: true, amap: crossTrackMock.amap });
    expect(crossTrackMock.drivingCalls).toHaveLength(1);
    expect(resCross[0]!.points).toBe(twoStepLeg.points);

    // Fidelity gate rejects detourRatio > 1.38 even when cross-track <= 220 m.
    const zigzagMock = createRoadMock({
      drivingPath: () => {
        const out: [number, number][] = [];
        for (let i = 0; i <= 16; i += 1) {
          out.push([116.3 + (0.028 * i) / 16, 39.9 + (i % 2 === 0 ? 0 : 0.0014)]);
        }
        return out;
      },
    });
    const svcDetour = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const resDetour = await svcDetour.snapLegs({ legs: [twoStepLeg], enableRoadSnap: true, amap: zigzagMock.amap });
    expect(resDetour[0]!.points).toBe(twoStepLeg.points);

    // Fidelity gate rejects ratio < 0.80 and walking cross-track > 120 m.
    const dogleg = [pt(t0, 116.3, 39.9), pt(t0 + 60_000, 116.305, 39.9), pt(t0 + 120_000, 116.305, 39.904)];
    expect(passesFidelityGate(dogleg, [[116.3, 39.9], [116.305, 39.904]], 220)).toBe(false);
    expect(
      passesFidelityGate(
        [pt(t0, 116.3, 39.9), pt(t0 + 300_000, 116.308, 39.9)],
        [[116.3, 39.9], [116.3, 39.9013], [116.308, 39.9013], [116.308, 39.9]],
        120,
      ),
    ).toBe(false);

    // Remote 10003 error locks the daily budget.
    const shortLeg: HistoryTripLeg = {
      index: 0,
      startMs: t0,
      endMs: t0 + 180_000,
      distanceMeters: 1280,
      points: [pt(t0, 116.3, 39.9), pt(t0 + 180_000, 116.315, 39.9)],
    };
    const lockStorage = memStorage();
    const budget = new GeocoderDailyBudget({ storage: lockStorage, storageKey: ROAD_SNAP_BUDGET_STORAGE_KEY, dailyCap: 60, defaultCap: 60, maxCap: 150 });
    const lockMock = createRoadMock({ errCode: "10003" });
    const svcLock = new RoadSnapService({ storage: lockStorage, budget, minIntervalMs: 0, now: () => t0 });
    await svcLock.snapLegs({ legs: [shortLeg], enableRoadSnap: true, amap: lockMock.amap });
    expect(svcLock.getBudgetStatus().locked).toBe(true);
    await svcLock.snapLegs({ legs: [shortLeg], enableRoadSnap: true, amap: lockMock.amap });
    expect(lockMock.drivingCalls).toHaveLength(1);
  });

  it("picks the best candidate route from MULTI_POLICIES in one call and uses driving5 cache keys", async () => {
    const t0 = 1_700_000_000_000;
    const anchors = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 180_000, 116.3234, 39.9),
      pt(t0 + 360_000, 116.3468, 39.9),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[2]!.timestampMs,
      distanceMeters: 4000,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({
      drivingPolicyValue: 5,
      drivingRoutes: () => [
        // Candidate 0 detours 500 m north from the middle anchor.
        {
          distance: 4120,
          time: 360,
          path: [
            [116.3, 39.9],
            [116.3234, 39.9045],
            [116.3468, 39.9],
          ],
        },
        // Candidate 1 passes the gate but shifts 160 m north with a 5x travel time.
        {
          distance: 4020,
          time: 1800,
          path: [
            [116.3, 39.9],
            [116.3234, 39.90144],
            [116.3468, 39.9],
          ],
        },
        // Candidate 2 stays close to the middle anchor and matches the observed duration.
        {
          distance: 4005,
          time: 360,
          path: [
            [116.3, 39.9],
            [116.3234, 39.9001],
            [116.3468, 39.9],
          ],
        },
      ],
    });
    const storage = memStorage();
    const svc = new RoadSnapService({ storage, minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(1);
    expect(mock.drivingCalls[0]!.policy).toBe(5);
    expect(res!.points.some((p) => Math.abs(p.gcjLat - 39.9001) < 1e-4)).toBe(true);
    expect(res!.points.every((p) => p.gcjLat < 39.9005)).toBe(true);
    expect(storage.data.get(ROAD_SNAP_CACHE_STORAGE_KEY)).toContain("driving5:");
  });

  it("accepts orthogonal grid drives with 4 km / 7 min steps and still skips 25 min gaps", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const toCoord = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number) => {
      const [lng, lat] = toCoord(x, y);
      return pt(ts, lng, lat);
    };
    const anchors = [
      fromM(t0, 0, 0),
      fromM(t0 + 7 * 60_000, 2828, 2828),
      fromM(t0 + 14 * 60_000, 5656, 5656),
    ];
    // Each step spans 4 km with ratio 1.414 and a 1.414 km corner offset from the chord.
    const gridPath: [number, number][] = [
      toCoord(0, 0),
      toCoord(0, 2000),
      toCoord(2000, 2000),
      toCoord(2000, 2828),
      toCoord(2828, 2828),
      toCoord(2828, 4828),
      toCoord(4828, 4828),
      toCoord(4828, 5656),
      toCoord(5656, 5656),
    ];
    expect(passesFidelityGate(anchors, gridPath, 220)).toBe(true);
    const rawDist =
      haversineDistanceMeters(anchors[0]!.gcjLng, anchors[0]!.gcjLat, anchors[1]!.gcjLng, anchors[1]!.gcjLat) +
      haversineDistanceMeters(anchors[1]!.gcjLng, anchors[1]!.gcjLat, anchors[2]!.gcjLng, anchors[2]!.gcjLat);
    const snappedDist = gridPath.reduce(
      (sum, p, i) => (i ? sum + haversineDistanceMeters(gridPath[i - 1]![0], gridPath[i - 1]![1], p[0], p[1]) : 0),
      0,
    );
    expect(snappedDist / rawDist).toBeGreaterThan(1.4);
    expect(snappedDist / rawDist).toBeLessThan(1.43);

    const gridLeg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[2]!.timestampMs,
      distanceMeters: rawDist,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({ drivingPath: () => gridPath });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [gridLeg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(1);
    expect(mock.drivingCalls[0]!.policy).toBe(5);
    expect(res!.points.length).toBe(gridPath.length);

    // Sparse 25 min gaps still bypass all AMap requests.
    const sparsePts = [
      fromM(t0, 0, 0),
      fromM(t0 + 25 * 60_000, 4000, 0),
    ];
    const sparseLeg: HistoryTripLeg = {
      index: 0,
      startMs: sparsePts[0]!.timestampMs,
      endMs: sparsePts[1]!.timestampMs,
      distanceMeters: 4000,
      anchors: sparsePts,
      points: fitCentripetalTrack(sparsePts),
    };
    const mockSparse = createRoadMock();
    const resSparse = await svc.snapLegs({ legs: [sparseLeg], enableRoadSnap: true, amap: mockSparse.amap });
    expect(mockSparse.drivingCalls).toHaveLength(0);
    expect(mockSparse.walkingCalls).toHaveLength(0);
    expect(mockSparse.graspCalls).toHaveLength(0);
    expect(resSparse[0]!.points).toBe(sparseLeg.points);
  });
});
