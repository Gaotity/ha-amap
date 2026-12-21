import { describe, expect, it, vi } from "vitest";
import { AmapTrackLayer } from "../../src/amap/track-layer";
import {
  buildLegTrackSegments,
  computeTrackConfidenceSummary,
  type HistoryTrackPoint,
  type HistoryTripLeg,
  type NormalizedHistoryEntry,
} from "../../src/data/history";
import { fitClothoidTrack } from "../../src/geo/clothoid";
import { gcj02ToWgs84, wgs84ToGcj02 } from "../../src/geo/coord-transform";
import { extractMotionAttrs, mergeTrackerTelemetry, smoothTrackRts } from "../../src/geo/kinematics";
import { planeScale, ptDist } from "../../src/geo/spline";
import type { AMapMap, AMapNamespace } from "../../src/types/amap";

const BASE_MS = 1_700_000_000_000;
const BASE_LNG = 116.4;
const BASE_LAT = 39.9;
const M_LAT = 111_320;
const M_LNG = planeScale(BASE_LAT);

function makePoint(
  eastM: number,
  northM: number,
  tSec: number,
  overrides: Partial<HistoryTrackPoint> = {},
): HistoryTrackPoint {
  const gcjLng = BASE_LNG + eastM / M_LNG;
  const gcjLat = BASE_LAT + northM / M_LAT;
  return {
    timestampMs: BASE_MS + tSec * 1000,
    rawLng: gcjLng,
    rawLat: gcjLat,
    gcjLng,
    gcjLat,
    wgsLng: gcjLng,
    wgsLat: gcjLat,
    gpsAccuracy: 25,
    state: "not_home",
    zoneId: null,
    zoneLabel: null,
    ...overrides,
  };
}

function lateralOffset(pt: HistoryTrackPoint, trueNorthM: number): number {
  return (pt.gcjLat - BASE_LAT) * M_LAT - trueNorthM;
}

describe("kinematics telemetry fusion and RTS smoother", () => {
  it("normalizes course, heading, bearing, and non-negative speed", () => {
    expect(extractMotionAttrs({ course: 370, speed: 12.5 })).toEqual({ courseDeg: 10, speedMps: 12.5 });
    expect(extractMotionAttrs({ heading: -90, speed: 0 })).toEqual({ courseDeg: 270, speedMps: 0 });
    expect(extractMotionAttrs({ bearing: 180, speed: -3 })).toEqual({ courseDeg: 180, speedMps: null });
    expect(extractMotionAttrs({ course: Number.NaN, bearing: 450, speed: "fast" })).toEqual({
      courseDeg: null,
      speedMps: null,
    });
    expect(extractMotionAttrs({ heading: null, bearing: 450, speed: 4 })).toEqual({
      courseDeg: 90,
      speedMps: 4,
    });
  });

  it("merges nearby telemetry onto anchors and splices valid intermediate fixes into gaps", () => {
    const a0 = makePoint(0, 0, 0, { gpsAccuracy: 40 });
    const a1 = makePoint(800, 0, 180, { gpsAccuracy: 50 });
    const [a0WgsLng, a0WgsLat] = gcj02ToWgs84(a0.gcjLng, a0.gcjLat);
    const [midWgsLng, midWgsLat] = [116.404, 39.9005];
    const [midGcjLng, midGcjLat] = wgs84ToGcj02(midWgsLng, midWgsLat);

    const trackerEntries: NormalizedHistoryEntry[] = [
      {
        timestampMs: BASE_MS + 10_000,
        state: "not_home",
        attributes: { course: 90, speed: 8.2, gps_accuracy: 12 },
      },
      // Valid intermediate fix inside 180s gap and >45m from both anchors.
      {
        timestampMs: BASE_MS + 90_000,
        state: "not_home",
        attributes: { latitude: midWgsLat, longitude: midWgsLng, gps_accuracy: 20, course: 88, speed: 7.5 },
      },
      // Rejected because gps_accuracy > 65.
      {
        timestampMs: BASE_MS + 110_000,
        state: "not_home",
        attributes: { latitude: midWgsLat + 0.001, longitude: midWgsLng + 0.001, gps_accuracy: 95 },
      },
      // Rejected because distance to anchor a0 is <= 45m.
      {
        timestampMs: BASE_MS + 60_000,
        state: "not_home",
        attributes: { latitude: a0WgsLat, longitude: a0WgsLng + 0.0001, gps_accuracy: 15 },
      },
      {
        timestampMs: BASE_MS + 170_000,
        state: "not_home",
        attributes: { bearing: 95, speed: 6.1, gps_accuracy: 80 },
      },
    ];

    const merged = mergeTrackerTelemetry([a0, a1], trackerEntries, "wgs84");
    expect(merged).toHaveLength(3);
    expect(merged[0]!.courseDeg).toBe(90);
    expect(merged[0]!.speedMps).toBe(8.2);
    expect(merged[0]!.gpsAccuracy).toBe(12);

    expect(merged[1]!.timestampMs).toBe(BASE_MS + 90_000);
    expect(merged[1]!.gcjLng).toBeCloseTo(midGcjLng, 6);
    expect(merged[1]!.gcjLat).toBeCloseTo(midGcjLat, 6);
    expect(merged[1]!.courseDeg).toBe(88);
    expect(merged[1]!.speedMps).toBe(7.5);

    expect(merged[2]!.courseDeg).toBe(95);
    expect(merged[2]!.speedMps).toBe(6.1);
    // Looser tracker accuracy must not replace tighter anchor accuracy.
    expect(merged[2]!.gpsAccuracy).toBe(50);
  });

  it("reduces noise on interior points, preserves endpoints and zones, and writes navigation headings", () => {
    const noiseOffsets = [0, 32, -30, 35, -28, 34, -31, 30, -29, 0];
    const noisy = noiseOffsets.map((dy, idx) =>
      makePoint(idx * 120, dy, idx * 10, {
        gpsAccuracy: 45,
        zoneId: idx === 4 ? "zone.stop" : null,
        courseDeg: 90,
        speedMps: 12,
      }),
    );

    const smoothed = smoothTrackRts(noisy);
    expect(smoothed).toHaveLength(noisy.length);

    // Endpoints and zone points have zero positional shift.
    expect(ptDist(smoothed[0]!, noisy[0]!)).toBe(0);
    expect(ptDist(smoothed[4]!, noisy[4]!)).toBe(0);
    expect(ptDist(smoothed[9]!, noisy[9]!)).toBe(0);

    const interiorIndices = [1, 2, 3, 5, 6, 7, 8];
    const rawRms = Math.sqrt(
      interiorIndices.reduce((s, i) => s + lateralOffset(noisy[i]!, 0) ** 2, 0) / interiorIndices.length,
    );
    const smoothRms = Math.sqrt(
      interiorIndices.reduce((s, i) => s + lateralOffset(smoothed[i]!, 0) ** 2, 0) / interiorIndices.length,
    );
    expect(smoothRms).toBeLessThan(rawRms * 0.75);

    for (let i = 0; i < smoothed.length; i += 1) {
      expect(Number.isFinite(smoothed[i]!.headingRad)).toBe(true);
      // Eastbound track has navigation heading near +PI/2.
      expect(smoothed[i]!.headingRad!).toBeCloseTo(Math.PI / 2, 0);
      if (i > 0 && i < smoothed.length - 1 && noisy[i]!.zoneId === null) {
        expect(ptDist(smoothed[i]!, noisy[i]!)).toBeLessThanOrEqual(Math.min(0.65 * 45, 35) + 1e-6);
      }
    }
  });
});

describe("Bertolazzi-Frego G1 clothoid interpolation", () => {
  it("passes through all anchors exactly with smooth heading continuity", () => {
    const anchors: HistoryTrackPoint[] = [
      makePoint(0, 0, 0, { headingRad: 0 }),
      makePoint(180, 420, 45, { headingRad: Math.PI / 4 }),
      makePoint(600, 620, 90, { headingRad: Math.PI / 2 }),
      makePoint(1080, 620, 135, { headingRad: Math.PI / 2 }),
    ];

    const curve = fitClothoidTrack(anchors);
    expect(curve.length).toBeGreaterThan(anchors.length);
    for (const anchor of anchors) {
      const match = curve.find((pt) => pt.timestampMs === anchor.timestampMs);
      expect(match).toBeDefined();
      expect(ptDist(match!, anchor)).toBeLessThan(1e-9);
    }

    // Make sure that turns stay smooth along curved chords without large heading jumps.
    for (let i = 1; i < curve.length; i += 1) {
      const a = curve[i - 1]!;
      const b = curve[i]!;
      if (typeof a.headingRad === "number" && typeof b.headingRad === "number") {
        let diff = b.headingRad - a.headingRad;
        while (diff > Math.PI) diff -= 2 * Math.PI;
        while (diff <= -Math.PI) diff += 2 * Math.PI;
        expect(Math.abs(diff)).toBeLessThan(0.5);
      }
    }

    // Verify curve bows east on the first northbound chord with northeast exit heading.
    const firstMid = curve.find((pt) => pt.timestampMs > anchors[0]!.timestampMs && pt.timestampMs < anchors[1]!.timestampMs)!;
    expect(firstMid.gcjLng).toBeGreaterThan(anchors[0]!.gcjLng);

    // Make sure that the last interior vertex sits within one chord step before anchor b.
    const idx1 = curve.findIndex((pt) => pt.timestampMs === anchors[1]!.timestampMs);
    const prevToB = curve[idx1 - 1]!;
    expect(ptDist(prevToB, anchors[1]!)).toBeLessThan(260);
    expect(prevToB.headingRad!).toBeLessThan(anchors[1]!.headingRad! + 0.01);
    expect(prevToB.headingRad!).toBeGreaterThan(anchors[0]!.headingRad!);
  });

  it("falls back cleanly on sharp angle reversals exceeding 1.35 rad", () => {
    const anchors: HistoryTrackPoint[] = [
      makePoint(0, 0, 0, { headingRad: Math.PI }),
      makePoint(0, 300, 30, { headingRad: -Math.PI / 2 }),
      makePoint(300, 300, 60, { headingRad: Math.PI }),
    ];
    const curve = fitClothoidTrack(anchors);
    expect(curve.length).toBeGreaterThan(anchors.length);
    for (const pt of curve) {
      expect(Number.isFinite(pt.gcjLng)).toBe(true);
      expect(Number.isFinite(pt.gcjLat)).toBe(true);
    }
    expect(ptDist(curve[0]!, anchors[0]!)).toBe(0);
    expect(ptDist(curve[curve.length - 1]!, anchors[2]!)).toBe(0);
  });
});

describe("confidence summary, inferred ribbon styling, and anchor dots", () => {
  it("computes distance-weighted confidence summary and returns null when unscored", () => {
    const unscoredLeg: HistoryTripLeg = {
      index: 0,
      startMs: BASE_MS,
      endMs: BASE_MS + 60_000,
      distanceMeters: 500,
      points: [makePoint(0, 0, 0), makePoint(500, 0, 60)],
    };
    expect(computeTrackConfidenceSummary([unscoredLeg])).toBeNull();

    const highPts = [
      makePoint(0, 0, 0, { confidence: "high", confidenceScore: 0.92 }),
      makePoint(300, 0, 30, { confidence: "high", confidenceScore: 0.92 }),
    ];
    const inferredPts = [
      makePoint(300, 0, 30, { confidence: "inferred", confidenceScore: 0.6 }),
      makePoint(1000, 0, 100, { confidence: "inferred", confidenceScore: 0.6 }),
    ];
    const leg: HistoryTripLeg = {
      index: 0,
      startMs: BASE_MS,
      endMs: BASE_MS + 100_000,
      distanceMeters: 1000,
      points: [...highPts, ...inferredPts],
      historyAssisted: true,
    };

    const summary = computeTrackConfidenceSummary([leg]);
    expect(summary).toEqual({
      overallPct: 70,
      verifiedPct: 30,
      simulatedPct: 70,
      historyAssisted: true,
    });
  });

  it("styles inferred primary segments as continuous translucent solid ribbons and treats road-snapped gaps as inferred", () => {
    const anchors = [
      makePoint(0, 0, 0, { confidence: "high", confidenceScore: 0.95 }),
      makePoint(600, 0, 60, { confidence: "high", confidenceScore: 0.95 }),
      makePoint(5200, 0, 1200, { confidence: "inferred", confidenceScore: 0.55 }),
    ];
    const roadPts: HistoryTrackPoint[] = [
      anchors[0]!,
      makePoint(300, 0, 30, { confidence: "high", confidenceScore: 0.95 }),
      anchors[1]!,
      ...Array.from({ length: 10 }, (_, idx) =>
        makePoint(600 + (idx + 1) * 418, 0, 60 + (idx + 1) * 103, {
          confidence: "inferred",
          confidenceScore: 0.55,
        }),
      ),
      anchors[2]!,
    ];

    const segs = buildLegTrackSegments(
      [
        {
          index: 0,
          startMs: BASE_MS,
          endMs: BASE_MS + 1_200_000,
          distanceMeters: 5200,
          anchors,
          points: roadPts,
        },
      ],
      { isDark: true },
    );

    const highSegs = segs.filter((s) => s.confidence === "high");
    const inferredSegs = segs.filter((s) => s.confidence === "inferred");
    const gapSegs = segs.filter((s) => s.confidence === "gap");

    expect(gapSegs).toHaveLength(0);
    expect(highSegs.length).toBeGreaterThan(0);
    expect(inferredSegs.length).toBeGreaterThan(0);

    for (const s of highSegs) {
      expect(s.strokeStyle).toBe("solid");
      expect(s.strokeWeight).toBe(5);
      expect(s.strokeOpacity).toBe(0.86);
      expect(s.isOutline).toBe(true);
      expect(s.borderWeight).toBe(1.5);
      expect(s.showDir).toBe(true);
    }

    for (const s of inferredSegs) {
      expect(s.strokeStyle).toBe("solid");
      expect(s.strokeDasharray).toBeUndefined();
      expect(s.strokeWeight).toBe(4.4);
      expect(s.strokeOpacity).toBe(0.58);
      expect(s.isOutline).toBe(false);
      expect(s.borderWeight).toBe(0);
      expect(s.showDir).toBe(false);
    }
  });

  it("keeps inferred segments solid without dashes and renders deduplicated anchor dots capped at 64", () => {
    const polyOpts: Array<Record<string, unknown>> = [];
    const markerOpts: Array<Record<string, unknown>> = [];
    class MockPolyline {
      constructor(opts: Record<string, unknown>) {
        polyOpts.push(opts);
      }
      setOptions = vi.fn();
    }
    class MockMarker {
      constructor(opts: Record<string, unknown>) {
        markerOpts.push(opts);
      }
      setPosition = vi.fn();
    }
    const add = vi.fn();
    const remove = vi.fn();
    const mockMap = { add, remove } as unknown as AMapMap;
    const mockAmap = { Polyline: MockPolyline, Marker: MockMarker } as unknown as AMapNamespace;

    const anchors = Array.from({ length: 80 }, (_, idx) => makePoint(idx * 150, 0, idx * 10));
    const segs = buildLegTrackSegments([
      {
        index: 0,
        startMs: anchors[0]!.timestampMs,
        endMs: anchors[79]!.timestampMs,
        distanceMeters: 79 * 150,
        points: anchors.map((a) => ({ ...a, confidence: "inferred", confidenceScore: 0.5 })),
      },
    ]);

    const layer = new AmapTrackLayer();
    layer.setTrack(mockAmap, mockMap, segs, anchors, true);
    expect(polyOpts.every((o) => o.strokeStyle === "solid" && o.strokeDasharray === undefined)).toBe(true);
    expect(markerOpts.length).toBeLessThanOrEqual(64);
    expect(markerOpts[0]!.position).toEqual([anchors[0]!.gcjLng, anchors[0]!.gcjLat]);
    expect(markerOpts[markerOpts.length - 1]!.position).toEqual([anchors[79]!.gcjLng, anchors[79]!.gcjLat]);
    expect(markerOpts[0]!.zIndex).toBe(92);
    const el = markerOpts[0]!.content as HTMLElement;
    expect(el.getAttribute("data-track-anchor")).toBe("true");
    expect(el.getAttribute("data-anchor-primary")).toBe("true");
    expect(el.style.cursor).toBe("pointer");
    expect(el.style.width).toBe("10px");

    layer.clear(mockMap);
    expect(remove).toHaveBeenCalledTimes(2);
  });
});
