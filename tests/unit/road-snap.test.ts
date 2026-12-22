import { describe, expect, it, vi } from "vitest";
import pkg from "../../package.json";
import { GeocoderDailyBudget, type StorageLike } from "../../src/amap/geocoder-budget";
import {
  findUnsupportedLoopEnvelopes,
  isUnobservableMicroLeg,
  measureUnsupportedLoopMeters,
  passesFidelityGate,
  ROAD_SNAP_BUDGET_STORAGE_KEY,
  ROAD_SNAP_CACHE_STORAGE_KEY,
  RoadSnapService,
  selectMacroViaSpecs,
} from "../../src/amap/road-snap-service";
import {
  buildCorridorSamples,
  computeCorridorSupport,
  CorridorMemoryCache,
  inferHabitualWaypoints,
} from "../../src/data/corridor-memory";
import { cleanTrackPoints, splitTrackIntoLegs, type HistoryTrackPoint, type HistoryTripLeg } from "../../src/data/history";
import type { ParsedMapEntity } from "../../src/data/entities";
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
    drivingNoRoadsWithWaypoints?: boolean;
    drivingNoRoadsMultiPolicy?: boolean;
    walkingEmpty?: boolean;
    drivingPath?: (pts: [number, number][], policy?: number) => [number, number][];
    drivingRoutes?: (
      pts: [number, number][],
    ) => Array<{ distance?: number; time?: number; path: [number, number][]; polyline?: string }>;
    walkingPath?: (a: [number, number], b: [number, number]) => [number, number][];
  } = {},
) {
  const drivingCalls: Array<{
    origin: unknown;
    dest: unknown;
    waypoints: unknown[];
    searchOpts: Record<string, unknown>;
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
      searchOptsOrCb: { waypoints?: [number, number][] } | ((s: string, r: unknown) => void),
      maybeCb?: (s: string, r: unknown) => void,
    ) {
      const isCb = typeof searchOptsOrCb === "function";
      const searchOpts = isCb ? {} : searchOptsOrCb;
      const cb = isCb ? searchOptsOrCb : maybeCb!;
      const waypoints = searchOpts.waypoints ?? [];
      drivingCalls.push({
        origin,
        dest,
        waypoints,
        searchOpts: searchOpts as Record<string, unknown>,
        policy: this._policy,
      });
      if (opts.errCode) {
        cb("error", { infocode: opts.errCode, info: "DAILY_QUERY_OVER_LIMIT" });
        return;
      }
      if (opts.drivingNoRoadsMultiPolicy && this._policy === (opts.drivingPolicyValue ?? 5)) {
        cb("no_data", "NO_ROADS_NEARBY");
        return;
      }
      if (opts.drivingNoRoadsWithWaypoints && waypoints.length > 0) {
        cb("no_data", "NO_ROADS_NEARBY");
        return;
      }
      if (opts.drivingRoutes) {
        cb("complete", {
          routes: opts.drivingRoutes([origin, ...waypoints, dest]).map((r) => ({
            distance: r.distance,
            time: r.time,
            steps: [r.polyline ? { polyline: r.polyline } : { path: r.path }],
          })),
        });
        return;
      }
      if (opts.drivingPath) {
        cb("complete", { routes: [{ steps: [{ path: opts.drivingPath([origin, ...waypoints, dest], this._policy) }] }] });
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
      if (opts.errCode) {
        cb("error", { infocode: opts.errCode, info: "DAILY_QUERY_OVER_LIMIT" });
        return;
      }
      if (opts.walkingEmpty) {
        cb("no_data", "NO_DATA");
        return;
      }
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
      ? { DrivingPolicy: { MULTI_POLICIES: opts.drivingPolicyValue, LEAST_TIME: 0, LEAST_DISTANCE: 2 } }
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
    expect(resGrasp[0]!.points[0]!.gcjLat).toBeCloseTo(39.9, 6);
    expect(resGrasp[0]!.points[0]!.confidence).toBe("inferred");
    expect(resGrasp[0]!.points.some((p) => Math.abs(p.gcjLat - 39.9005) < 5e-5)).toBe(true);

    // 3. GraspRoad error falls back to Driving.
    const mockFail = createRoadMock({ failGrasp: true });
    const svc2 = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    await svc2.snapLegs({ legs: [graspLeg], enableRoadSnap: true, amap: mockFail.amap });
    expect(mockFail.graspCalls).toHaveLength(1);
    expect(mockFail.drivingCalls).toHaveLength(1);

    // 4. High-speed leg (>220 km/h) bypasses AMap APIs.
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

    // 5. Sparse 5 km / 25 min urban gaps snap through AMap.Driving with inferred confidence.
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
    expect(mockSparse.drivingCalls).toHaveLength(1);
    expect(mockSparse.walkingCalls).toHaveLength(0);
    expect(mockSparse.graspCalls).toHaveLength(0);
    expect(resSparse[0]!.points.some((p) => Math.abs(p.gcjLat - 39.9004) < 1e-4)).toBe(true);
    expect(resSparse[0]!.points.every((p) => p.confidence === "inferred")).toBe(true);
    expect(resSparse[0]!.points.every((p) => (p.confidenceScore ?? 1) < 0.72)).toBe(true);
  });

  it("snaps mixed dense and 25 min sparse corridors in one call with per-span confidence", async () => {
    const t0 = 1_700_000_000_000;
    const raw = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 120_000, 116.312, 39.9012),
      // 5 km / 25 min unobserved gap.
      pt(t0 + 27 * 60_000, 116.3705, 39.9012),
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
    const mock = createRoadMock({
      drivingPath: () => [
        [116.3, 39.9],
        [116.306, 39.9006],
        [116.312, 39.9012],
        [116.3412, 39.9012],
        [116.3705, 39.9012],
        [116.3825, 39.9],
      ],
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(1);
    expect("waypoints" in mock.drivingCalls[0]!.searchOpts).toBe(false);
    expect(res!.anchors).toEqual(raw);
    expect(res!.points.length).toBeGreaterThan(raw.length);
    const gapMid = res!.points.find((p) => p.timestampMs > raw[1]!.timestampMs && p.timestampMs < raw[2]!.timestampMs);
    expect(gapMid?.confidence).toBe("inferred");
    expect((gapMid?.confidenceScore ?? 1) < 0.72).toBe(true);
    const denseStart = res!.points.find((p) => p.timestampMs < raw[1]!.timestampMs);
    expect(denseStart?.confidence).toBe("high");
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

    // Navigation sanity gate accepts 400 m off-road endpoints and 2.5x-4x urban detours as inferred.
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
    const offRoadMock = createRoadMock({
      drivingPath: () => [
        [116.3, 39.9036],
        [116.314, 39.9036],
        [116.328, 39.9036],
      ],
    });
    const svcOffRoad = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const resOffRoad = await svcOffRoad.snapLegs({ legs: [twoStepLeg], enableRoadSnap: true, amap: offRoadMock.amap });
    expect(offRoadMock.drivingCalls).toHaveLength(1);
    expect(resOffRoad[0]!.points.some((p) => Math.abs(p.gcjLat - 39.9036) < 1e-4)).toBe(true);
    expect(resOffRoad[0]!.points.every((p) => p.confidence === "inferred")).toBe(true);
    expect(resOffRoad[0]!.points.every((p) => (p.confidenceScore ?? 1) < 0.72)).toBe(true);

    const bridgeDetourPts = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 300_000, 116.3234, 39.9),
    ];
    const bridgeDetourLeg: HistoryTripLeg = {
      index: 0,
      startMs: bridgeDetourPts[0]!.timestampMs,
      endMs: bridgeDetourPts[1]!.timestampMs,
      distanceMeters: 2000,
      anchors: bridgeDetourPts,
      points: fitCentripetalTrack(bridgeDetourPts),
    };
    // Bridge detour path is ~3x the 2 km chord.
    const bridgeMock = createRoadMock({
      drivingPath: () => [
        [116.3, 39.9],
        [116.3, 39.918],
        [116.3234, 39.918],
        [116.3234, 39.9],
      ],
    });
    const svcBridge = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const resBridge = await svcBridge.snapLegs({ legs: [bridgeDetourLeg], enableRoadSnap: true, amap: bridgeMock.amap });
    expect(bridgeMock.drivingCalls).toHaveLength(1);
    expect(resBridge[0]!.points.some((p) => Math.abs(p.gcjLat - 39.918) < 1e-4)).toBe(true);
    expect(resBridge[0]!.points.every((p) => p.confidence === "inferred")).toBe(true);
    expect(resBridge[0]!.points.every((p) => (p.confidenceScore ?? 1) < 0.72)).toBe(true);

    // Fidelity gate rejects collapsed shortcuts (ratio < 0.45) and +0.5 deg cross-city excursions.
    const hairpin = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 60_000, 116.32, 39.9),
      pt(t0 + 120_000, 116.302, 39.9),
    ];
    expect(passesFidelityGate(hairpin, [[116.3, 39.9], [116.302, 39.9]], 220)).toBe(false);
    const excursionMock = createRoadMock({ detour: true });
    const svcExcursion = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const resExcursion = await svcExcursion.snapLegs({ legs: [bridgeDetourLeg], enableRoadSnap: true, amap: excursionMock.amap });
    expect(resExcursion[0]!.points).toBe(bridgeDetourLeg.points);

    // Remote 10003 error locks the daily budget and records a Chinese diagnostic string.
    const shortLeg: HistoryTripLeg = {
      index: 0,
      startMs: t0,
      endMs: t0 + 180_000,
      distanceMeters: 1280,
      points: [pt(t0, 116.3, 39.9), pt(t0 + 180_000, 116.315, 39.9)],
    };
    const lockStorage = memStorage();
    const budget = new GeocoderDailyBudget({ storage: lockStorage, storageKey: ROAD_SNAP_BUDGET_STORAGE_KEY, dailyCap: 150, defaultCap: 150, maxCap: 300 });
    const lockMock = createRoadMock({ errCode: "10003" });
    const svcLock = new RoadSnapService({ storage: lockStorage, budget, minIntervalMs: 0, now: () => t0 });
    await svcLock.snapLegs({ legs: [shortLeg], enableRoadSnap: true, amap: lockMock.amap });
    expect(svcLock.getBudgetStatus().locked).toBe(true);
    expect(svcLock.getLastDiagnostic()).toMatch(/[\u4e00-\u9fff]/);
    await svcLock.snapLegs({ legs: [shortLeg], enableRoadSnap: true, amap: lockMock.amap });
    expect(lockMock.drivingCalls).toHaveLength(1);
    expect(svcLock.getLastDiagnostic()).toBe("高德算路配额保护已触发");
  });

  it("picks the best candidate route from MULTI_POLICIES in one call and uses driving9 cache keys", async () => {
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
    expect(storage.data.get(ROAD_SNAP_CACHE_STORAGE_KEY)).toContain("driving9:");
  });

  it("accepts orthogonal grid drives with 4 km / 7 min steps and snaps 25 min gaps as inferred", async () => {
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

    // Sparse 25 min gaps now snap through AMap.Driving with inferred confidence.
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
    expect(mockSparse.drivingCalls).toHaveLength(1);
    expect(mockSparse.walkingCalls).toHaveLength(0);
    expect(mockSparse.graspCalls).toHaveLength(0);
    expect(resSparse[0]!.points.every((p) => p.confidence === "inferred")).toBe(true);
    expect(resSparse[0]!.points.every((p) => (p.confidenceScore ?? 1) < 0.72)).toBe(true);
  });

  it("uses historical corridor memory to select the habitual road and raise confidence to high", async () => {
    const t0 = 1_700_000_000_000;
    const histTs = t0 - 2 * 86_400_000;
    const a = pt(t0, 116.3, 39.9);
    const b = pt(t0 + 25 * 60_000, 116.3585, 39.9);
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: a.timestampMs,
      endMs: b.timestampMs,
      distanceMeters: 5000,
      anchors: [a, b],
      points: [a, b],
    };

    const historicalSamples = buildCorridorSamples(
      [
        { timestampMs: histTs, state: "not_home", attributes: { longitude: 116.3, latitude: 39.9, gps_accuracy: 12, course: 90 } },
        { timestampMs: histTs + 120_000, state: "not_home", attributes: { longitude: 116.3146, latitude: 39.904, gps_accuracy: 12, course: 90 } },
        { timestampMs: histTs + 240_000, state: "not_home", attributes: { longitude: 116.3292, latitude: 39.904, gps_accuracy: 12, course: 90 } },
        { timestampMs: histTs + 360_000, state: "not_home", attributes: { longitude: 116.3439, latitude: 39.904, gps_accuracy: 12, course: 90 } },
        { timestampMs: histTs + 480_000, state: "not_home", attributes: { longitude: 116.3585, latitude: 39.9, gps_accuracy: 12, course: 90 } },
        // Exclude entries inside the current trip window and coarse fixes (> 100 m).
        { timestampMs: t0 + 60_000, state: "not_home", attributes: { longitude: 116.3292, latitude: 39.896, gps_accuracy: 10, course: 90 } },
        { timestampMs: histTs + 600_000, state: "not_home", attributes: { longitude: 116.3292, latitude: 39.89, gps_accuracy: 180, course: 90 } },
      ],
      "gcj02",
    );

    const waypoints = inferHabitualWaypoints(a, b, historicalSamples, a.timestampMs, b.timestampMs);
    expect(waypoints).toHaveLength(3);
    expect(waypoints[0]![0]).toBeLessThan(waypoints[1]![0]);
    expect(waypoints[1]![0]).toBeLessThan(waypoints[2]![0]);
    expect(waypoints.every(([, lat]) => Math.abs(lat - 39.904) < 1e-4)).toBe(true);

    const directPath: [number, number][] = [
      [116.3, 39.9],
      [116.3146, 39.896],
      [116.3292, 39.896],
      [116.3439, 39.896],
      [116.3585, 39.9],
    ];
    const habitualPath: [number, number][] = [
      [116.3, 39.9],
      [116.3146, 39.904],
      [116.3292, 39.904],
      [116.3439, 39.904],
      [116.3585, 39.9],
    ];
    expect(computeCorridorSupport(habitualPath, historicalSamples, a.timestampMs, b.timestampMs)).toBe(1);
    expect(computeCorridorSupport(directPath, historicalSamples, a.timestampMs, b.timestampMs)).toBeLessThan(0.5);

    const mock = createRoadMock({
      drivingRoutes: () => [
        { distance: 5050, time: 1500, path: directPath },
        { distance: 5250, time: 1500, path: habitualPath },
      ],
    });
    const storage = memStorage();
    const svc = new RoadSnapService({ storage, minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({
      legs: [leg],
      enableRoadSnap: true,
      amap: mock.amap,
      historicalSamples,
    });
    expect(mock.drivingCalls).toHaveLength(1);
    expect("waypoints" in mock.drivingCalls[0]!.searchOpts).toBe(false);
    expect(storage.data.get(ROAD_SNAP_CACHE_STORAGE_KEY)).toContain("driving9:");
    expect(storage.data.get(ROAD_SNAP_CACHE_STORAGE_KEY)).not.toContain("|v:");
    expect(res!.historyAssisted).toBe(true);
    expect(res!.points.some((p) => Math.abs(p.gcjLat - 39.904) < 1e-4)).toBe(true);
    expect(res!.points.every((p) => p.confidence === "high")).toBe(true);
    expect(res!.points.every((p) => (p.confidenceScore ?? 0) >= 0.72)).toBe(true);

    // CorridorMemoryCache returns empty arrays when the WebSocket query causes an error.
    const callWS = vi.fn().mockRejectedValue(new Error("ws unavailable"));
    const memCache = new CorridorMemoryCache({ now: () => t0 });
    const fallbackCtx = await memCache.getPriorContext({
      hass: { callWS } as unknown as Parameters<CorridorMemoryCache["getPriorContext"]>[0]["hass"],
      entity: { entityId: "person.demo", sourceEntityId: "device_tracker.demo", coordType: "wgs84" } as ParsedMapEntity,
      nowMs: t0,
    });
    expect(fallbackCtx).toEqual({ trackerEntries: [], historicalSamples: [], entityEntries: [] });
  });

  it("prefers a heading-aligned arterial over a wrong-heading route with sharp turns", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const toCoord = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const startPt = pt(t0, 116.3, 39.9, { headingRad: Math.PI / 2 });
    const [endLng, endLat] = toCoord(2000, 0);
    const endPt = pt(t0 + 200_000, endLng, endLat, { headingRad: Math.PI / 2 });
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: startPt.timestampMs,
      endMs: endPt.timestampMs,
      distanceMeters: 2000,
      anchors: [startPt, endPt],
      points: [startPt, endPt],
    };

    const arterialPath: [number, number][] = [toCoord(0, 0), toCoord(1000, 0), toCoord(2000, 0)];
    const ratRunPath: [number, number][] = [
      toCoord(0, 0),
      toCoord(0, 180),
      toCoord(600, 180),
      toCoord(600, 0),
      toCoord(1200, 0),
      toCoord(1200, 180),
      toCoord(2000, 180),
      toCoord(2000, 0),
    ];
    const mock = createRoadMock({
      drivingRoutes: () => [
        { distance: 2600, time: 200, path: ratRunPath },
        { distance: 2000, time: 200, path: arterialPath },
      ],
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(1);
    expect(res!.points).toHaveLength(arterialPath.length);
    expect(res!.points.every((p) => Math.abs(p.gcjLat - 39.9) < 1e-5)).toBe(true);
  });

  it("keeps congestion slowdowns in driving mode, omits empty waypoints with 6-decimal coords, falls back pairwise on NO_ROADS_NEARBY, and falls back from empty walking", async () => {
    const t0 = 1_700_000_000_000;

    // 1. Congestion slowdown (5 km/h middle step) inside a multi-km drive stays in driving mode.
    const drivePts = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 180_000, 116.318, 39.9),
      pt(t0 + 432_000, 116.3221, 39.9), // ~350 m in 252 s => ~5 km/h
      pt(t0 + 612_000, 116.3401, 39.9),
    ];
    const driveLeg: HistoryTripLeg = {
      index: 0,
      startMs: drivePts[0]!.timestampMs,
      endMs: drivePts[3]!.timestampMs,
      distanceMeters: 3420,
      anchors: drivePts,
      points: fitCentripetalTrack(drivePts),
    };
    const mockDrive = createRoadMock();
    const svcDrive = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    await svcDrive.snapLegs({ legs: [driveLeg], enableRoadSnap: true, amap: mockDrive.amap });
    expect(mockDrive.drivingCalls).toHaveLength(1);
    expect(mockDrive.walkingCalls).toHaveLength(0);

    // 2. Two-point leg passes {} (no waypoints property) and 6-decimal rounded coordinates.
    const twoPtLeg: HistoryTripLeg = {
      index: 0,
      startMs: t0,
      endMs: t0 + 180_000,
      distanceMeters: 1500,
      points: [pt(t0, 116.30012345, 39.90098765), pt(t0 + 180_000, 116.31876543, 39.90123456)],
    };
    const mockTwoPt = createRoadMock({
      drivingRoutes: ([a, b]) => [
        {
          distance: 1550,
          time: 180,
          path: [],
          polyline: `${a![0]},${a![1]};${(a![0] + b![0]) / 2},${(a![1] + b![1]) / 2 + 0.0004};${b![0]},${b![1]}`,
        },
      ],
    });
    const svcTwoPt = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resTwoPt] = await svcTwoPt.snapLegs({ legs: [twoPtLeg], enableRoadSnap: true, amap: mockTwoPt.amap });
    expect(mockTwoPt.drivingCalls).toHaveLength(1);
    expect("waypoints" in mockTwoPt.drivingCalls[0]!.searchOpts).toBe(false);
    expect(mockTwoPt.drivingCalls[0]!.origin).toEqual([116.300123, 39.900988]);
    expect(mockTwoPt.drivingCalls[0]!.dest).toEqual([116.318765, 39.901235]);
    expect(resTwoPt!.points.some((p) => Math.abs(p.gcjLat - 39.901511) < 1e-4)).toBe(true);

    // 3. NO_ROADS_NEARBY changes from Stage 1 (0-wp) to Stage 2 (1 macro via) to Stage 3 (2 pairwise LEAST_TIME calls).
    const bendPts = [
      pt(t0, 116.3, 39.9),
      pt(t0 + 120_000, 116.315, 39.908),
      pt(t0 + 240_000, 116.33, 39.9),
    ];
    const bendLeg: HistoryTripLeg = {
      index: 0,
      startMs: bendPts[0]!.timestampMs,
      endMs: bendPts[2]!.timestampMs,
      distanceMeters: 3100,
      anchors: bendPts,
      points: fitCentripetalTrack(bendPts),
    };
    const mockPair = createRoadMock({ drivingPolicyValue: 5, drivingNoRoadsMultiPolicy: true });
    const svcPair = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resPair] = await svcPair.snapLegs({ legs: [bendLeg], enableRoadSnap: true, amap: mockPair.amap });
    expect(mockPair.drivingCalls).toHaveLength(4);
    expect(mockPair.drivingCalls[0]!.waypoints).toHaveLength(0);
    expect(mockPair.drivingCalls[0]!.policy).toBe(5);
    expect(mockPair.drivingCalls[1]!.waypoints).toHaveLength(1);
    expect(mockPair.drivingCalls[1]!.policy).toBe(5);
    expect(mockPair.drivingCalls[2]!.policy).toBe(0);
    expect(mockPair.drivingCalls[3]!.policy).toBe(0);
    expect("waypoints" in mockPair.drivingCalls[2]!.searchOpts).toBe(false);
    expect("waypoints" in mockPair.drivingCalls[3]!.searchOpts).toBe(false);
    expect(resPair!.points.length).toBeGreaterThan(bendPts.length);
    expect(svcPair.getLastDiagnostic()).toBeNull();

    // 4. Empty Walking response falls back to Driving.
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
    const mockWalkFail = createRoadMock({ walkingEmpty: true });
    const svcWalk = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resWalk] = await svcWalk.snapLegs({ legs: [walkLeg], enableRoadSnap: true, amap: mockWalkFail.amap });
    expect(mockWalkFail.walkingCalls.length).toBeGreaterThanOrEqual(1);
    expect(mockWalkFail.drivingCalls).toHaveLength(1);
    expect(resWalk!.points.some((p) => Math.abs(p.gcjLat - 39.9004) < 1e-4)).toBe(true);
  });

  it("uses package-versioned cache key, keeps v5 budget key, and recovers from JSONP script-block events through direct proxy fetch", async () => {
    expect(ROAD_SNAP_CACHE_STORAGE_KEY).toBe("ha-amap-card:road-snap-cache:v0.7.7");
    expect(ROAD_SNAP_CACHE_STORAGE_KEY).toBe(`ha-amap-card:road-snap-cache:v${pkg.version}`);
    expect(ROAD_SNAP_BUDGET_STORAGE_KEY).toBe("ha-amap-card:road-snap-budget:v5");

    const t0 = 1_700_000_000_000;
    const driveLeg: HistoryTripLeg = {
      index: 0,
      startMs: t0,
      endMs: t0 + 180_000,
      distanceMeters: 2000,
      points: [pt(t0, 116.3, 39.9), pt(t0 + 180_000, 116.3234, 39.9)],
    };
    const walkLeg: HistoryTripLeg = {
      index: 0,
      startMs: t0,
      endMs: t0 + 600_000,
      distanceMeters: 740,
      points: [pt(t0, 116.39, 39.9), pt(t0 + 600_000, 116.3986, 39.9)],
    };

    const makeBlockedAmap = () =>
      ({
        Driving: class {
          search(
            _origin: [number, number],
            _dest: [number, number],
            _opts: Record<string, unknown>,
            cb: (st: string, res: unknown) => void,
          ) {
            cb("error", "[object Event]");
          }
        },
        Walking: class {
          search(
            _origin: [number, number],
            _dest: [number, number],
            cb: (st: string, res: unknown) => void,
          ) {
            cb("error", "[object Event]");
          }
        },
        plugin: vi.fn((_p: string | string[], cb: () => void) => cb()),
      }) as unknown as AMapNamespace;

    const prevSec = typeof window !== "undefined" ? window._AMapSecurityConfig : undefined;
    try {
      // 1. Driving script block recovers through direct JSON fetch, uses 1 budget unit, and caches the result.
      const fetchDrive = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "1",
          route: {
            paths: [
              {
                distance: "2050",
                duration: "180",
                steps: [{ polyline: "116.3,39.9;116.3117,39.9006;116.3234,39.9" }],
              },
            ],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchDrive);

      const driveStorage = memStorage();
      const driveSvc = new RoadSnapService({ storage: driveStorage, minIntervalMs: 0, now: () => t0 });
      const [driveRes] = await driveSvc.snapLegs({
        legs: [driveLeg],
        enableRoadSnap: true,
        amap: makeBlockedAmap(),
        amapKey: "test-js-key",
        serviceHost: "http://ha.local:8123/_AMapService",
      });
      expect(fetchDrive).toHaveBeenCalledTimes(1);
      const driveUrl = new URL(String(fetchDrive.mock.calls[0]![0]));
      expect(driveUrl.origin + driveUrl.pathname).toBe("http://ha.local:8123/_AMapService/v3/direction/driving");
      expect(driveUrl.searchParams.has("callback")).toBe(false);
      expect(driveUrl.searchParams.get("key")).toBe("test-js-key");
      expect(driveUrl.searchParams.get("strategy")).toBe("10");
      expect(driveSvc.getBudgetStatus().count).toBe(1);
      expect(driveStorage.data.has(ROAD_SNAP_CACHE_STORAGE_KEY)).toBe(true);
      expect(driveSvc.getLastDiagnostic()).toBeNull();
      expect(driveRes!.points.some((p) => Math.abs(p.gcjLat - 39.9006) < 1e-4)).toBe(true);

      // 2. Walking script block recovers through /_AMapService/v3/direction/walking.
      const fetchWalk = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "1",
          route: {
            paths: [
              {
                distance: "780",
                duration: "600",
                steps: [{ polyline: "116.39,39.9;116.3943,39.9004;116.3986,39.9" }],
              },
            ],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchWalk);

      const walkStorage = memStorage();
      const walkSvc = new RoadSnapService({ storage: walkStorage, minIntervalMs: 0, now: () => t0 });
      const [walkRes] = await walkSvc.snapLegs({
        legs: [walkLeg],
        enableRoadSnap: true,
        amap: makeBlockedAmap(),
        amapKey: "test-js-key",
        serviceHost: "http://ha.local:8123/_AMapService",
      });
      expect(fetchWalk).toHaveBeenCalledTimes(1);
      const walkUrl = new URL(String(fetchWalk.mock.calls[0]![0]));
      expect(walkUrl.origin + walkUrl.pathname).toBe("http://ha.local:8123/_AMapService/v3/direction/walking");
      expect(walkUrl.searchParams.has("callback")).toBe(false);
      expect(walkSvc.getBudgetStatus().count).toBe(1);
      expect(walkStorage.data.has(ROAD_SNAP_CACHE_STORAGE_KEY)).toBe(true);
      expect(walkSvc.getLastDiagnostic()).toBeNull();
      expect(walkRes!.points.some((p) => Math.abs(p.gcjLat - 39.9004) < 1e-4)).toBe(true);

      // 3. Proxy fetch API error exposes the real infocode instead of [object Event].
      const fetchErr = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "0", info: "USERKEY_PLAT_NOMATCH", infocode: "10009" }),
      });
      vi.stubGlobal("fetch", fetchErr);

      const errSvc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
      await errSvc.snapLegs({
        legs: [driveLeg],
        enableRoadSnap: true,
        amap: makeBlockedAmap(),
        amapKey: "test-js-key",
        serviceHost: "http://ha.local:8123/_AMapService",
      });
      const errDiag = errSvc.getLastDiagnostic();
      expect(errDiag).toContain("10009");
      expect(errDiag).not.toContain("[object Event]");

      // 4. Without a proxy fallback, [object Event] reports the Chinese restart hint.
      if (typeof window !== "undefined") {
        window._AMapSecurityConfig = undefined;
      }
      const noProxySvc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
      await noProxySvc.snapLegs({
        legs: [driveLeg],
        enableRoadSnap: true,
        amap: makeBlockedAmap(),
      });
      expect(noProxySvc.getLastDiagnostic()).toBe("高德算路脚本被浏览器拦截（请重启 HA 更新代理）");
    } finally {
      vi.unstubAllGlobals();
      if (typeof window !== "undefined") {
        window._AMapSecurityConfig = prevSec;
      }
    }
  });

  it("keeps noisy expressway fixes on zero-waypoint Stage 1 route", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const fromM = (ts: number, x: number, y: number, extra: Partial<HistoryTrackPoint> = {}) =>
      pt(ts, 116.3 + x / mLng, 39.9 + y / mLat, extra);
    const anchors = [
      fromM(t0, 0, 0),
      // 40 m lateral GPS noise on expressway.
      fromM(t0 + 120_000, 1500, 40, { gpsAccuracy: 20 }),
      // Large lateral offset but < 850 m from destination.
      fromM(t0 + 210_000, 2500, 600, { gpsAccuracy: 20 }),
      fromM(t0 + 240_000, 3000, 0),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[3]!.timestampMs,
      distanceMeters: 3100,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({
      drivingPath: () => [
        [116.3, 39.9],
        [116.3 + 1500 / mLng, 39.9],
        [116.3 + 3000 / mLng, 39.9],
      ],
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(1);
    expect("waypoints" in mock.drivingCalls[0]!.searchOpts).toBe(false);
  });

  it("keeps legal divided-expressway U-turn routes intact and prefers candidate 0 with sparse endpoints", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    // Divided-expressway U-turn bridge: 85 m separation, 900 m north and 900 m south on auxiliary road.
    const uTurnRoute: [number, number][] = [
      xy(0, 0),
      xy(500, 0),
      xy(500, 900),
      xy(585, 900),
      xy(585, 0),
      xy(1200, 0),
    ];
    // Secondary alternative with slightly fewer sharp turns but not the #1 recommended route.
    const altRoute: [number, number][] = [
      xy(0, 0),
      xy(600, 120),
      xy(1200, 0),
    ];
    const sparseEndpoints = [
      pt(t0, ...xy(0, 0), { gpsAccuracy: 15 }),
      pt(t0 + 240_000, ...xy(1200, 0), { gpsAccuracy: 15 }),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: sparseEndpoints[0]!.timestampMs,
      endMs: sparseEndpoints[1]!.timestampMs,
      distanceMeters: 1200,
      anchors: sparseEndpoints,
      points: fitCentripetalTrack(sparseEndpoints),
    };
    const mock = createRoadMock({
      drivingPolicyValue: 5,
      drivingRoutes: () => [
        { distance: 3085, time: 240, path: uTurnRoute },
        { distance: 1225, time: 240, path: altRoute },
      ],
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(res!.points).toHaveLength(uTurnRoute.length);
    for (let i = 0; i < uTurnRoute.length; i += 1) {
      expect(res!.points[i]!.gcjLng).toBeCloseTo(uTurnRoute[i]![0], 6);
      expect(res!.points[i]!.gcjLat).toBeCloseTo(uTurnRoute[i]![1], 6);
    }
  });

  it("prefers straight corridor vias and nudges fast driving waypoints +7 m right without mutating anchors", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number, extra: Partial<HistoryTrackPoint> = {}) =>
      pt(ts, ...xy(x, y), extra);

    // Northbound straight corridor with a sharp 45 deg interchange bend anchor in the same run.
    const northAnchors = [
      fromM(t0, 0, 0, { gpsAccuracy: 15 }),
      fromM(t0 + 50_000, -600, 900, { gpsAccuracy: 15 }),
      fromM(t0 + 100_000, -600, 1700, { gpsAccuracy: 15 }),
      fromM(t0 + 150_000, -600, 2500, { gpsAccuracy: 15 }),
      fromM(t0 + 190_000, -100, 3000, { gpsAccuracy: 15 }),
      fromM(t0 + 260_000, 1200, 4000, { gpsAccuracy: 15 }),
    ];
    const northVias = selectMacroViaSpecs(northAnchors, [xy(0, 0), xy(1200, 4000)]);
    expect(northVias).toHaveLength(1);
    expect(northVias[0]!.anchor).toBe(northAnchors[2]);
    // Right of North (0 rad) is East (+7 m longitude, ~0 m latitude).
    expect((northVias[0]!.queryCoord[0] - northAnchors[2]!.gcjLng) * mLng).toBeCloseTo(7, 1);
    expect((northVias[0]!.queryCoord[1] - northAnchors[2]!.gcjLat) * mLat).toBeCloseTo(0, 1);

    // Eastbound fast straight corridor nudges queryCoord -7 m south while keeping stored anchors intact.
    const eastAnchors = [
      fromM(t0, 0, 0, { gpsAccuracy: 15 }),
      fromM(t0 + 50_000, 900, 1000, { gpsAccuracy: 15 }),
      fromM(t0 + 100_000, 1700, 1000, { gpsAccuracy: 15 }),
      fromM(t0 + 150_000, 2500, 1000, { gpsAccuracy: 15 }),
      fromM(t0 + 210_000, 3400, 0, { gpsAccuracy: 15 }),
    ];
    const eastLeg: HistoryTripLeg = {
      index: 0,
      startMs: eastAnchors[0]!.timestampMs,
      endMs: eastAnchors[4]!.timestampMs,
      distanceMeters: 4200,
      anchors: eastAnchors,
      points: fitCentripetalTrack(eastAnchors),
    };
    const mock = createRoadMock({
      drivingPath: (pts) => (pts.length === 2 ? [xy(0, 0), xy(3400, 0)] : [xy(0, 0), xy(1700, 1000), xy(3400, 0)]),
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [eastLeg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(2);
    const wp = mock.drivingCalls[1]!.waypoints[0] as [number, number];
    expect((wp[0] - eastAnchors[2]!.gcjLng) * mLng).toBeCloseTo(0, 1);
    expect((wp[1] - eastAnchors[2]!.gcjLat) * mLat).toBeCloseTo(-7, 1);
    expect(res!.anchors).toEqual(eastAnchors);
  });

  it("retries offending vias through alt candidates and heals mid-route figure-8 loops with road bridges", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number, extra: Partial<HistoryTrackPoint> = {}) =>
      pt(ts, ...xy(x, y), extra);

    // 1. Offending via near a figure-8 loop retries once using spec.alt (clean corridor anchor >= 600 m away).
    const retryAnchors = [
      fromM(t0, 0, 0, { gpsAccuracy: 15 }),
      fromM(t0 + 50_000, -700, -1000, { gpsAccuracy: 15 }),
      fromM(t0 + 100_000, -700, -1800, { gpsAccuracy: 15 }),
      fromM(t0 + 150_000, -700, -2600, { gpsAccuracy: 15 }),
      fromM(t0 + 200_000, -700, -3400, { gpsAccuracy: 15 }),
      fromM(t0 + 260_000, 1400, -4000, { gpsAccuracy: 15 }),
    ];
    const retryVias = selectMacroViaSpecs(retryAnchors, [xy(0, 0), xy(1400, -4000)]);
    expect(retryVias).toHaveLength(1);
    expect(retryVias[0]!.alt).toBeDefined();
    const retryLeg: HistoryTripLeg = {
      index: 0,
      startMs: retryAnchors[0]!.timestampMs,
      endMs: retryAnchors[5]!.timestampMs,
      distanceMeters: 5000,
      anchors: retryAnchors,
      points: fitCentripetalTrack(retryAnchors),
    };
    const figure8Via: [number, number][] = [
      xy(0, 0),
      xy(-700, -1000),
      xy(-700, -1800),
      xy(-685, -2200),
      xy(-420, -2200),
      xy(-420, -1800),
      xy(-700, -1800),
      xy(-700, -3400),
      xy(1400, -4000),
    ];
    const cleanAltRoute: [number, number][] = [
      xy(0, 0),
      xy(-700, -1000),
      xy(-700, -3400),
      xy(1400, -4000),
    ];
    const mockRetry = createRoadMock({
      drivingPath: (pts) => {
        if (pts.length === 2) {
          return [xy(0, 0), xy(1400, -4000)];
        }
        const wpLat = pts[1]![1];
        const primaryLat = retryVias[0]!.queryCoord[1];
        return Math.abs(wpLat - primaryLat) < 1e-4 ? figure8Via : cleanAltRoute;
      },
    });
    const svcRetry = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resRetry] = await svcRetry.snapLegs({ legs: [retryLeg], enableRoadSnap: true, amap: mockRetry.amap });
    expect(mockRetry.drivingCalls).toHaveLength(3);
    const retryCoords = resRetry!.points.map((p): [number, number] => [p.gcjLng, p.gcjLat]);
    expect(measureUnsupportedLoopMeters(retryCoords, retryAnchors, true)).toBe(0);

    // 2. When a bend via has no alt, healSyntheticLoops splices a zero-waypoint AMap.Driving flyover bridge.
    const healAnchors = [
      fromM(t0, 0, 0, { gpsAccuracy: 15 }),
      fromM(t0 + 120_000, 0, -1500, { gpsAccuracy: 15 }),
      fromM(t0 + 240_000, 900, -2700, { gpsAccuracy: 15 }),
    ];
    const healLeg: HistoryTripLeg = {
      index: 0,
      startMs: healAnchors[0]!.timestampMs,
      endMs: healAnchors[2]!.timestampMs,
      distanceMeters: 3100,
      anchors: healAnchors,
      points: fitCentripetalTrack(healAnchors),
    };
    const fig8Trunk: [number, number][] = [
      xy(0, 0),
      xy(0, -1000),
      xy(0, -1450),
      xy(220, -1450),
      xy(220, -1000),
      xy(0, -1000),
      xy(0, -1500),
      xy(0, -2100),
      xy(900, -2700),
    ];
    const bridgeSentinelMid = xy(12, -1250);
    const mockHeal = createRoadMock({
      drivingPath: (pts) => {
        if (pts.length === 2) {
          const origY = (pts[0]![1] - 39.9) * mLat;
          if (origY < -200) {
            return [pts[0]!, bridgeSentinelMid, pts[1]!];
          }
          return [xy(0, 0), xy(1200, -600), xy(900, -2700)];
        }
        return fig8Trunk;
      },
    });
    const svcHeal = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resHeal] = await svcHeal.snapLegs({ legs: [healLeg], enableRoadSnap: true, amap: mockHeal.amap });
    expect(mockHeal.drivingCalls.length).toBeGreaterThanOrEqual(3);
    expect(mockHeal.drivingCalls[2]!.waypoints).toHaveLength(0);
    const healCoords = resHeal!.points.map((p): [number, number] => [p.gcjLng, p.gcjLat]);
    expect(measureUnsupportedLoopMeters(healCoords, healAnchors, true)).toBe(0);
    expect(
      healCoords.some(([lng, lat]) => haversineDistanceMeters(lng, lat, bridgeSentinelMid[0], bridgeSentinelMid[1]) < 5),
    ).toBe(true);
    expect(healCoords.every(([lng]) => (lng - 116.3) * mLng < 100 || lng > xy(100, 0)[0])).toBe(true);
    expect(
      healCoords.every(([lng, lat]) => Math.abs((lng - 116.3) * mLng - 220) > 5 || (lat - 39.9) * mLat < -1500),
    ).toBe(true);
  });

  it("trims wrong-carriageway U-turn stems at start and end with zero extra bridge calls", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number) => pt(ts, ...xy(x, y), { gpsAccuracy: 15 });

    // Start stem goes 240 m south then doubles back 18 m east before continuing north.
    const startAnchors = [fromM(t0, 0, 0), fromM(t0 + 60_000, 18, 600), fromM(t0 + 120_000, 18, 1200)];
    const startLeg: HistoryTripLeg = {
      index: 0,
      startMs: startAnchors[0]!.timestampMs,
      endMs: startAnchors[2]!.timestampMs,
      distanceMeters: 1200,
      anchors: startAnchors,
      points: fitCentripetalTrack(startAnchors),
    };
    const mockStart = createRoadMock({
      drivingPath: () => [xy(0, 0), xy(0, -240), xy(18, -240), xy(18, 0), xy(18, 1200)],
    });
    const svcStart = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resStart] = await svcStart.snapLegs({ legs: [startLeg], enableRoadSnap: true, amap: mockStart.amap });
    expect(mockStart.drivingCalls).toHaveLength(1);
    expect(Math.min(...resStart!.points.map((p) => (p.gcjLat - 39.9) * mLat))).toBeGreaterThanOrEqual(-25);

    // End tail overshoots 240 m past destination then doubles back 18 m east.
    const endAnchors = [fromM(t0, 0, 0), fromM(t0 + 60_000, 0, 600), fromM(t0 + 120_000, 18, 1200)];
    const endLeg: HistoryTripLeg = {
      index: 0,
      startMs: endAnchors[0]!.timestampMs,
      endMs: endAnchors[2]!.timestampMs,
      distanceMeters: 1200,
      anchors: endAnchors,
      points: fitCentripetalTrack(endAnchors),
    };
    const mockEnd = createRoadMock({
      drivingPath: () => [xy(0, 0), xy(0, 1200), xy(0, 1440), xy(18, 1440), xy(18, 1200)],
    });
    const svcEnd = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resEnd] = await svcEnd.snapLegs({ legs: [endLeg], enableRoadSnap: true, amap: mockEnd.amap });
    expect(mockEnd.drivingCalls).toHaveLength(1);
    expect(Math.max(...resEnd!.points.map((p) => (p.gcjLat - 39.9) * mLat))).toBeLessThanOrEqual(1225);
  });

  it("preserves driven out-and-back round-trips and 90-degree grade-separated cloverleaf ramps", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number) => pt(ts, ...xy(x, y), { gpsAccuracy: 15 });

    // 1. Chronological entry -> far apex -> return anchors preserve an out-and-back round-trip.
    const roundTripAnchors = [
      fromM(t0, 0, 0),
      fromM(t0 + 60_000, 9, 590),
      fromM(t0 + 120_000, 18, 10),
      fromM(t0 + 180_000, 600, 0),
    ];
    const roundTripPath: [number, number][] = [xy(0, 0), xy(0, 600), xy(18, 600), xy(18, 0), xy(600, 0)];
    expect(findUnsupportedLoopEnvelopes(roundTripPath, roundTripAnchors, true)).toEqual([]);
    const roundTripLeg: HistoryTripLeg = {
      index: 0,
      startMs: roundTripAnchors[0]!.timestampMs,
      endMs: roundTripAnchors[3]!.timestampMs,
      distanceMeters: 1800,
      anchors: roundTripAnchors,
      points: fitCentripetalTrack(roundTripAnchors),
    };
    const mockRound = createRoadMock({ drivingPath: () => roundTripPath });
    const svcRound = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resRound] = await svcRound.snapLegs({ legs: [roundTripLeg], enableRoadSnap: true, amap: mockRound.amap });
    expect(mockRound.drivingCalls).toHaveLength(1);
    expect(Math.max(...resRound!.points.map((p) => (p.gcjLat - 39.9) * mLat))).toBeGreaterThanOrEqual(590);

    // 2. Grade-separated 90-degree right-hand cloverleaf left-turn ramp (ds = 520 m <= 700 m, excursion <= 185 m).
    // Straight endpoints only prove the geometric exemption works without anchor support.
    const cloverAnchors = [fromM(t0, 0, -400), fromM(t0 + 60_000, -400, 0)];
    const cloverPath: [number, number][] = [
      xy(0, -400),
      xy(0, 0),
      xy(0, 130),
      xy(130, 130),
      xy(130, 0),
      xy(0, 0),
      xy(-400, 0),
    ];
    expect(findUnsupportedLoopEnvelopes(cloverPath, cloverAnchors, true)).toEqual([]);
    const cloverLeg: HistoryTripLeg = {
      index: 0,
      startMs: cloverAnchors[0]!.timestampMs,
      endMs: cloverAnchors[1]!.timestampMs,
      distanceMeters: 900,
      anchors: cloverAnchors,
      points: fitCentripetalTrack(cloverAnchors),
    };
    const mockClover = createRoadMock({ drivingPath: () => cloverPath });
    const svcClover = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resClover] = await svcClover.snapLegs({ legs: [cloverLeg], enableRoadSnap: true, amap: mockClover.amap });
    expect(mockClover.drivingCalls).toHaveLength(1);
    expect(resClover!.points.length).toBeGreaterThanOrEqual(cloverPath.length - 1);
    expect(Math.max(...resClover!.points.map((p) => (p.gcjLat - 39.9) * mLat))).toBeGreaterThanOrEqual(125);
  });

  it("removes a terminal viaduct S-coil and heals a downstream expressway U-turn through LEAST_DISTANCE", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number) => pt(ts, ...xy(x, y), { gpsAccuracy: 15 });

    // Synthetic route near 116.3, 39.9: origin S-coil (~450 deg, 920 m, > 200 m west) then eastbound expressway
    // with a 1,900 m opposite-direction U-turn detour.
    const anchors = [
      fromM(t0, 0, 0),
      fromM(t0 + 120_000, 1400, 0),
      fromM(t0 + 240_000, 3200, 0),
    ];
    const sCoil: [number, number][] = [
      xy(0, 0),
      xy(-120, 0),
      xy(-120, 120),
      xy(80, 120),
      xy(80, 220),
      xy(-120, 220),
      xy(-120, 100),
      xy(120, 100),
      xy(120, 0),
    ];
    const uTurnDetour: [number, number][] = [
      xy(1200, 0),
      xy(1850, 0),
      xy(1850, 160),
      xy(1200, 160),
      xy(1200, 0),
      xy(1640, 0),
    ];
    const multiRoute: [number, number][] = [...sCoil, xy(600, 0), ...uTurnDetour, xy(3200, 0)];
    const directRampMid = xy(1420, 0);

    const leg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[2]!.timestampMs,
      distanceMeters: 3200,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({
      drivingPolicyValue: 5,
      walkingEmpty: true,
      drivingPath: (pts, policy) => {
        const origX = (pts[0]![0] - 116.3) * mLng;
        const destX = (pts[pts.length - 1]![0] - 116.3) * mLng;
        if (origX > 400 && destX < 2800) {
          return policy === 2 ? [pts[0]!, directRampMid, pts[pts.length - 1]!] : [pts[0]!, ...uTurnDetour, pts[pts.length - 1]!];
        }
        return multiRoute;
      },
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    const coords = res!.points.map((p): [number, number] => [p.gcjLng, p.gcjLat]);
    expect(mock.drivingCalls.some((c) => c.policy === 2)).toBe(true);
    expect(Math.min(...coords.map(([lng]) => (lng - 116.3) * mLng))).toBeGreaterThanOrEqual(-1);
    expect(Math.max(...coords.map(([, lat]) => (lat - 39.9) * mLat))).toBeLessThanOrEqual(20);
    expect(measureUnsupportedLoopMeters(coords, anchors, true)).toBe(0);
    expect(
      coords.some(([lng, lat]) => haversineDistanceMeters(lng, lat, directRampMid[0], directRampMid[1]) < 5),
    ).toBe(true);
  });

  it("heals two independent mid-route loops and escapes a trapped 1 km origin slip-road at padM 1350", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const fromM = (ts: number, x: number, y: number) => pt(ts, ...xy(x, y), { gpsAccuracy: 15 });

    // 1. Two independent figure-8 loops (1,100 m + 1,500 m) on one eastbound chunk both heal sequentially.
    const twoLoopAnchors = [
      fromM(t0, 0, 0),
      fromM(t0 + 120_000, 2000, 0),
      fromM(t0 + 240_000, 4200, 0),
    ];
    const loopA: [number, number][] = [
      xy(900, 0),
      xy(1250, 0),
      xy(1250, 200),
      xy(900, 200),
      xy(900, 0),
    ];
    const loopB: [number, number][] = [
      xy(2600, 0),
      xy(3050, 0),
      xy(3050, 300),
      xy(2600, 300),
      xy(2600, 0),
    ];
    const twoLoopPath: [number, number][] = [xy(0, 0), ...loopA, xy(2000, 0), ...loopB, xy(4200, 0)];
    const twoLoopLeg: HistoryTripLeg = {
      index: 0,
      startMs: twoLoopAnchors[0]!.timestampMs,
      endMs: twoLoopAnchors[2]!.timestampMs,
      distanceMeters: 4200,
      anchors: twoLoopAnchors,
      points: fitCentripetalTrack(twoLoopAnchors),
    };
    const mockTwoLoop = createRoadMock({
      drivingPolicyValue: 5,
      drivingPath: (pts, policy) => {
        const origX = (pts[0]![0] - 116.3) * mLng;
        const destX = (pts[pts.length - 1]![0] - 116.3) * mLng;
        if (policy === 2 && origX > 100 && destX < 4100) {
          return [pts[0]!, pts[pts.length - 1]!];
        }
        return twoLoopPath;
      },
    });
    const svcTwoLoop = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resTwoLoop] = await svcTwoLoop.snapLegs({ legs: [twoLoopLeg], enableRoadSnap: true, amap: mockTwoLoop.amap });
    const twoLoopCoords = resTwoLoop!.points.map((p): [number, number] => [p.gcjLng, p.gcjLat]);
    expect(measureUnsupportedLoopMeters(twoLoopCoords, twoLoopAnchors, true)).toBe(0);
    expect(Math.max(...twoLoopCoords.map(([, lat]) => (lat - 39.9) * mLat))).toBeLessThanOrEqual(20);
    expect(mockTwoLoop.drivingCalls.filter((c) => c.policy === 2).length).toBeGreaterThanOrEqual(2);

    // 2. Barrier-trapped 1,000 m origin slip-road: 280 m and 680 m bridges stay inside the loop; 1,350 m escapes.
    const trapAnchors = [
      fromM(t0, 0, 0),
      fromM(t0 + 120_000, 1400, 0),
      fromM(t0 + 240_000, 3200, 0),
    ];
    const trapLoop: [number, number][] = [
      xy(1000, 0),
      xy(1350, 0),
      xy(1350, 220),
      xy(1000, 220),
      xy(1000, 0),
    ];
    const trapPath: [number, number][] = [xy(0, 0), ...trapLoop, xy(3200, 0)];
    const escapeMid = xy(1150, 0);
    const trapLeg: HistoryTripLeg = {
      index: 0,
      startMs: trapAnchors[0]!.timestampMs,
      endMs: trapAnchors[2]!.timestampMs,
      distanceMeters: 3200,
      anchors: trapAnchors,
      points: fitCentripetalTrack(trapAnchors),
    };
    const mockTrap = createRoadMock({
      drivingPolicyValue: 5,
      drivingPath: (pts) => {
        const origX = (pts[0]![0] - 116.3) * mLng;
        const destX = (pts[pts.length - 1]![0] - 116.3) * mLng;
        if (Math.abs(origX) < 5 && Math.abs(destX - 3200) < 5) {
          return trapPath;
        }
        if (Math.abs(origX) < 5 && destX < 3200) {
          return [pts[0]!, escapeMid, pts[pts.length - 1]!];
        }
        // Shorter 280 m / 680 m bridges remain trapped and return the loop.
        return [pts[0]!, ...trapLoop, pts[pts.length - 1]!];
      },
    });
    const svcTrap = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [resTrap] = await svcTrap.snapLegs({ legs: [trapLeg], enableRoadSnap: true, amap: mockTrap.amap });
    const trapCoords = resTrap!.points.map((p): [number, number] => [p.gcjLng, p.gcjLat]);
    expect(measureUnsupportedLoopMeters(trapCoords, trapAnchors, true)).toBe(0);
    expect(
      trapCoords.some(([lng, lat]) => haversineDistanceMeters(lng, lat, escapeMid[0], escapeMid[1]) < 5),
    ).toBe(true);
    expect(
      mockTrap.drivingCalls.some(
        (c) =>
          c.policy === 2 &&
          Math.abs(((c.origin as [number, number])[0] - 116.3) * mLng) < 5 &&
          ((c.dest as [number, number])[0] - 116.3) * mLng < 3200,
      ),
    ).toBe(true);
  });

  it("connects gated compound arrival and departure without backtrack spurs and marks courtyard inferred", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const anchors = [
      pt(t0, ...xy(0, 195), { gpsAccuracy: 10 }),
      pt(t0 + 120_000, ...xy(400, 0), { gpsAccuracy: 12 }),
      pt(t0 + 240_000, ...xy(800, 195), { gpsAccuracy: 10 }),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[2]!.timestampMs,
      distanceMeters: 1200,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({
      drivingPath: () => [xy(-45, 0), xy(0, 0), xy(800, 0), xy(845, 0)],
      walkingPath: (a, b) => {
        const ax = (a[0] - 116.3) * mLng;
        if (ax < 100) {
          // Departure walk from 35 m inside compound to gate, then back along the street overshoot.
          return [xy(0, 160), xy(0, 0), b];
        }
        // Arrival walk from street overshoot back to gate, then 160 m north (35 m south of tower).
        return [a, xy(800, 0), xy(800, 160)];
      },
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    const pts = res!.points;
    const xs = pts.map((p) => (p.gcjLng - 116.3) * mLng);
    const dest = anchors[2]!;
    const orig = anchors[0]!;
    expect(mock.walkingCalls).toHaveLength(2);
    expect(haversineDistanceMeters(pts[0]!.gcjLng, pts[0]!.gcjLat, orig.gcjLng, orig.gcjLat)).toBeLessThan(0.5);
    expect(haversineDistanceMeters(pts.at(-1)!.gcjLng, pts.at(-1)!.gcjLat, dest.gcjLng, dest.gcjLat)).toBeLessThan(0.5);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(-1);
    expect(Math.max(...xs)).toBeLessThanOrEqual(801);
    const courtyardPts = pts.filter((p) => (p.gcjLat - 39.9) * mLat > 18);
    expect(courtyardPts.length).toBeGreaterThanOrEqual(4);
    expect(courtyardPts.every((p) => p.confidence === "inferred")).toBe(true);
    expect(pts[0]!.confidenceScore).toBeLessThanOrEqual(0.64);
    expect(pts.at(-1)!.confidenceScore).toBeLessThanOrEqual(0.64);
  });

  it("trims overshoot and closes directly to destination when AMap.Walking returns NO_DATA", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const anchors = [
      pt(t0, ...xy(0, 0), { gpsAccuracy: 10 }),
      pt(t0 + 180_000, ...xy(800, 195), { gpsAccuracy: 10 }),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[1]!.timestampMs,
      distanceMeters: 900,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({
      drivingPath: () => [xy(0, 0), xy(800, 0), xy(900, 0)],
      walkingEmpty: true,
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const [res] = await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    const pts = res!.points;
    const dest = anchors[1]!;
    expect(mock.walkingCalls).toHaveLength(1);
    expect(haversineDistanceMeters(pts.at(-1)!.gcjLng, pts.at(-1)!.gcjLat, dest.gcjLng, dest.gcjLat)).toBeLessThan(0.5);
    expect(Math.max(...pts.map((p) => (p.gcjLng - 116.3) * mLng))).toBeLessThanOrEqual(805);
    const tailPts = pts.filter((p) => (p.gcjLat - 39.9) * mLat > 18);
    expect(tailPts.length).toBeGreaterThanOrEqual(2);
    expect(tailPts.every((p) => p.confidence === "inferred" && (p.confidenceScore ?? 1) <= 0.64)).toBe(true);
  });

  it("sends zero extra AMap.Walking calls when driving endpoints are within 12 m", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const anchors = [
      pt(t0, ...xy(0, 0), { gpsAccuracy: 10 }),
      pt(t0 + 180_000, ...xy(1200, 0), { gpsAccuracy: 10 }),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[1]!.timestampMs,
      distanceMeters: 1200,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const mock = createRoadMock({
      drivingPath: () => [xy(5, 0), xy(600, 0), xy(1192, 0)],
    });
    const svc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    await svc.snapLegs({ legs: [leg], enableRoadSnap: true, amap: mock.amap });
    expect(mock.drivingCalls).toHaveLength(1);
    expect(mock.walkingCalls).toHaveLength(0);
  });

  it("omits unobservable same-zone micro-legs when service is healthy and preserves fallback when quota is locked", async () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const xy = (x: number, y: number): [number, number] => [116.3 + x / mLng, 39.9 + y / mLat];
    const anchors = [
      pt(t0, ...xy(0, 0), { zoneId: "zone.home", state: "home", gpsAccuracy: 10 }),
      pt(t0 + 120_000, ...xy(110, 0), { zoneId: "zone.home", state: "home", gpsAccuracy: 10 }),
    ];
    expect(isUnobservableMicroLeg(anchors)).toBe(true);
    const microLeg: HistoryTripLeg = {
      index: 0,
      startMs: anchors[0]!.timestampMs,
      endMs: anchors[1]!.timestampMs,
      distanceMeters: 110,
      anchors,
      points: fitCentripetalTrack(anchors),
    };
    const macroAnchors = [
      pt(t0 + 600_000, ...xy(0, 0), { gpsAccuracy: 10 }),
      pt(t0 + 780_000, ...xy(1200, 0), { gpsAccuracy: 10 }),
    ];
    const macroLeg: HistoryTripLeg = {
      index: 1,
      startMs: macroAnchors[0]!.timestampMs,
      endMs: macroAnchors[1]!.timestampMs,
      distanceMeters: 1200,
      anchors: macroAnchors,
      points: fitCentripetalTrack(macroAnchors),
    };
    const healthyMock = createRoadMock({
      walkingEmpty: true,
      drivingPath: (pts) => {
        const spanX = Math.abs((pts.at(-1)![0] - pts[0]![0]) * mLng);
        return spanX < 300 ? [xy(0, 0), xy(8, 0)] : [xy(0, 0), xy(600, 0), xy(1200, 0)];
      },
    });
    const healthySvc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    expect(await healthySvc.snapLegs({ legs: [microLeg], enableRoadSnap: true, amap: healthyMock.amap })).toEqual([]);
    expect(healthySvc.getLastDiagnostic()).toBeNull();

    // Surviving macro leg is re-indexed to 0 when an earlier micro-leg is omitted.
    const mixedSvc = new RoadSnapService({ storage: memStorage(), minIntervalMs: 0, now: () => t0 });
    const mixedOut = await mixedSvc.snapLegs({ legs: [microLeg, macroLeg], enableRoadSnap: true, amap: healthyMock.amap });
    expect(mixedOut).toHaveLength(1);
    expect(mixedOut[0]!.index).toBe(0);
    expect(mixedOut[0]!.startMs).toBe(macroLeg.startMs);

    // Quota lock (10003) keeps the fallback micro-leg intact.
    const lockStorage = memStorage();
    const budget = new GeocoderDailyBudget({
      storage: lockStorage,
      storageKey: ROAD_SNAP_BUDGET_STORAGE_KEY,
      dailyCap: 150,
      defaultCap: 150,
      maxCap: 300,
    });
    const lockedMock = createRoadMock({ errCode: "10003" });
    const lockedSvc = new RoadSnapService({ storage: lockStorage, budget, minIntervalMs: 0, now: () => t0 });
    const lockedOut = await lockedSvc.snapLegs({ legs: [microLeg], enableRoadSnap: true, amap: lockedMock.amap });
    expect(lockedOut).toHaveLength(1);
    expect(lockedSvc.getLastDiagnostic()).not.toBeNull();
  });
});
