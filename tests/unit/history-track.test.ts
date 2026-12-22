import { afterEach, describe, expect, it, vi } from "vitest";
import { MapInitCircuitBreaker } from "../../src/amap/circuit-breaker";
import { AmapMapRenderer, circlePixelRadius, circleZoomFade } from "../../src/amap/map-renderer";
import { AmapTrackLayer } from "../../src/amap/track-layer";
import "../../src/components/amap-timeline";
import type {
  AmapTimeline,
  HistoryHoursChangeDetail,
  TimelineFocusPointDetail,
  TimelinePlayStateDetail,
  TimelineSampleDetail,
} from "../../src/components/amap-timeline";
import { parseEntities, type ParsedMapEntity } from "../../src/data/entities";
import {
  buildGradientSegments,
  buildLegTrackSegments,
  buildPlaybackSchedule,
  computeMoveSignificance,
  compressZoneActivity,
  extendInProgressOrigin,
  fetchEntityHistory,
  formatDurationZh,
  formatTimeHm,
  interpolateTrackAtProgress,
  interpolateTrackAtTime,
  maxTrackSpreadMeters,
  normalizeHistoryEntries,
  progressForTimestamp,
  reassembleTrackPoints,
  splitTrackIntoLegs,
  type HistoryTrackPoint,
  type HistoryTripLeg,
} from "../../src/data/history";
import { gcj02ToBd09, haversineDistanceMeters, wgs84ToGcj02 } from "../../src/geo/coord-transform";
import type { AMapMap, AMapNamespace } from "../../src/types/amap";
import type { HomeAssistant } from "../../src/types/config";

function createTestEntities() {
  const hass: HomeAssistant = {
    states: {
      "zone.home": {
        entity_id: "zone.home",
        state: "1",
        attributes: {
          friendly_name: "家",
          latitude: 39.906217,
          longitude: 116.391275,
          radius: 150,
          icon: "mdi:home",
          persons: ["person.alice"],
        },
        last_changed: "2026-12-15T00:00:00Z",
        last_updated: "2026-12-15T00:00:00Z",
      },
      "zone.campus": {
        entity_id: "zone.campus",
        state: "0",
        attributes: {
          friendly_name: "园区",
          latitude: 39.95,
          longitude: 116.45,
          radius: 400,
        },
        last_changed: "2026-12-15T00:00:00Z",
        last_updated: "2026-12-15T00:00:00Z",
      },
      "zone.work": {
        entity_id: "zone.work",
        state: "0",
        attributes: {
          friendly_name: "公司",
          latitude: 39.9501,
          longitude: 116.4501,
          radius: 80,
          icon: "mdi:briefcase",
        },
        last_changed: "2026-12-15T00:00:00Z",
        last_updated: "2026-12-15T00:00:00Z",
      },
      "person.alice": {
        entity_id: "person.alice",
        state: "home",
        attributes: {
          friendly_name: "Alice",
          latitude: 39.906217,
          longitude: 116.391275,
        },
        last_changed: "2026-12-15T08:00:00Z",
        last_updated: "2026-12-15T08:00:00Z",
      },
      "device_tracker.car_bd": {
        entity_id: "device_tracker.car_bd",
        state: "not_home",
        attributes: {
          friendly_name: "Car",
          latitude: 31.23,
          longitude: 121.48,
        },
        last_changed: "2026-12-15T08:00:00Z",
        last_updated: "2026-12-15T08:00:00Z",
      },
    },
  };

  const snapshot = parseEntities(hass, {
    show_all: true,
    entities: [{ entity: "device_tracker.car_bd", coord_type: "bd09" }],
  });
  return { hass, snapshot };
}

function makePoints(count: number, startMs = 1_700_000_000_000, stepMs = 60_000): HistoryTrackPoint[] {
  return Array.from({ length: count }, (_, idx) => ({
    timestampMs: startMs + idx * stepMs,
    rawLng: 116.39 + idx * 0.001,
    rawLat: 39.9 + idx * 0.001,
    gcjLng: 116.396 + idx * 0.001,
    gcjLat: 39.901 + idx * 0.001,
    wgsLng: 116.39 + idx * 0.001,
    wgsLat: 39.9 + idx * 0.001,
    state: idx === 0 ? "home" : "not_home",
    zoneId: idx === 0 ? "zone.home" : null,
    zoneLabel: idx === 0 ? "家" : null,
  }));
}

describe("history data and trajectory helpers", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips callWS when hoursToShow <= 0 or hass.callWS is missing", async () => {
    const { hass, snapshot } = createTestEntities();
    const alice = snapshot.allById.get("person.alice")!;
    const callWS = vi.fn();
    const nowMs = Date.parse("2026-12-15T10:00:00Z");

    const zeroResult = await fetchEntityHistory({
      hass: { ...hass, callWS },
      entity: alice,
      zones: snapshot.zones,
      hoursToShow: 0,
      nowMs,
    });

    expect(callWS).not.toHaveBeenCalled();
    expect(zeroResult.disabled).toBe(true);
    expect(zeroResult.hours).toBe(0);
    expect(zeroResult.points).toEqual([]);
    expect(zeroResult.segments).toEqual([]);
    expect(zeroResult.zoneActivity).toEqual([]);
    expect(zeroResult.fetchedAtMs).toBe(nowMs);

    const noWsResult = await fetchEntityHistory({
      hass: { states: hass.states },
      entity: alice,
      zones: snapshot.zones,
      hoursToShow: 24,
      nowMs,
    });
    expect(noWsResult.disabled).toBe(false);
    expect(noWsResult.points).toEqual([]);
  });

  it("calls history/history_during_period with required flags, parses both formats, filters invalid coords, and converts locally", async () => {
    const { hass, snapshot } = createTestEntities();
    const alice = snapshot.allById.get("person.alice")!;
    const car = snapshot.allById.get("device_tracker.car_bd")!;
    const nowMs = Date.parse("2026-12-15T12:00:00Z");

    const t1Sec = Date.parse("2026-12-15T09:00:00Z") / 1000;
    const t2Iso = "2026-12-15T10:00:00Z";
    const t3Sec = Date.parse("2026-12-15T11:00:00Z") / 1000;

    const callWS = vi.fn(async () => ({
      "person.alice": [
        // Out-of-order full state entry
        {
          state: "not_home",
          attributes: { latitude: 39.92, longitude: 116.42 },
          last_updated: t2Iso,
          last_changed: t2Iso,
        },
        // Invalid (0,0) and out-of-range coordinates must be ignored from points
        {
          s: "not_home",
          a: { latitude: 0, longitude: 0 },
          lu: t1Sec + 30,
        },
        {
          s: "not_home",
          a: { latitude: 95, longitude: 185 },
          lu: t1Sec + 60,
        },
        {
          s: "not_home",
          a: { latitude: Number.NaN, longitude: 116.4 },
          lu: t1Sec + 90,
        },
        // Compressed entry at 09:00
        {
          s: "home",
          a: { latitude: 39.906217, longitude: 116.391275 },
          lu: t1Sec,
        },
        // Compressed entry at 11:00 using lc fallback
        {
          s: "公司",
          a: { latitude: 39.9501, longitude: 116.4501 },
          lc: t3Sec,
        },
      ],
    }));

    const result = await fetchEntityHistory({
      hass: { ...hass, callWS: callWS as unknown as HomeAssistant["callWS"] },
      entity: alice,
      zones: snapshot.zones,
      hoursToShow: 12,
      nowMs,
    });

    expect(callWS).toHaveBeenCalledTimes(1);
    expect(callWS).toHaveBeenCalledWith({
      type: "history/history_during_period",
      start_time: new Date(nowMs - 12 * 3_600_000).toISOString(),
      end_time: new Date(nowMs).toISOString(),
      entity_ids: ["person.alice"],
      minimal_response: false,
      no_attributes: false,
      significant_changes_only: false,
    });

    expect(result.disabled).toBe(false);
    expect(result.points).toHaveLength(3);
    expect(result.points.map((p) => p.timestampMs)).toEqual([
      t1Sec * 1000,
      Date.parse(t2Iso),
      t3Sec * 1000,
    ]);

    const [expectedGcjLng, expectedGcjLat] = wgs84ToGcj02(116.42, 39.92);
    expect(result.points[1]!.gcjLng).toBeCloseTo(expectedGcjLng, 6);
    expect(result.points[1]!.gcjLat).toBeCloseTo(expectedGcjLat, 6);
    expect(result.points[1]!.wgsLng).toBe(116.42);
    expect(result.points[1]!.wgsLat).toBe(39.92);
    expect(result.points[0]!.zoneId).toBe("zone.home");
    expect(result.points[2]!.zoneId).toBe("zone.work");
    expect(result.segments).toHaveLength(16);

    // Do a test of bd09 local coordinate conversion.
    const [bdLng, bdLat] = gcj02ToBd09(121.48, 31.23);
    const carWS = vi.fn(async () => ({
      "device_tracker.car_bd": [
        { s: "not_home", a: { latitude: bdLat, longitude: bdLng }, lu: t1Sec },
        { s: "not_home", a: { latitude: bdLat + 0.01, longitude: bdLng + 0.01 }, lu: t3Sec },
      ],
    }));
    const carResult = await fetchEntityHistory({
      hass: { ...hass, callWS: carWS as unknown as HomeAssistant["callWS"] },
      entity: car,
      zones: snapshot.zones,
      hoursToShow: 6,
      nowMs,
    });
    expect(carResult.points[0]!.gcjLng).toBeCloseTo(121.48, 5);
    expect(carResult.points[0]!.gcjLat).toBeCloseTo(31.23, 5);
  });

  it("builds 16-24 contiguous gradient segments with exact 1-point overlap and palette colors", () => {
    expect(buildGradientSegments([])).toEqual([]);
    expect(buildGradientSegments(makePoints(1))).toEqual([]);

    const twoSegs = buildGradientSegments(makePoints(2), { isDark: true });
    expect(twoSegs).toHaveLength(16);
    expect(twoSegs[0]!.strokeColor).toBe("#38bdf8");
    expect(twoSegs[15]!.strokeColor).toBe("#818cf8");

    const twentySegs = buildGradientSegments(makePoints(21), { isDark: true });
    expect(twentySegs).toHaveLength(20);
    for (let i = 0; i < twentySegs.length - 1; i += 1) {
      expect(twentySegs[i]!.path.at(-1)).toEqual(twentySegs[i + 1]!.path[0]);
      expect(twentySegs[i]!.strokeColor).toMatch(/^#[0-9a-f]{6}$/);
    }

    const lightSegs = buildGradientSegments(makePoints(45), { isDark: false });
    expect(lightSegs).toHaveLength(24);
    expect(lightSegs[0]!.strokeColor).toBe("#0ea5e9");
    expect(lightSegs[23]!.strokeColor).toBe("#4f46e5");
    for (let i = 0; i < lightSegs.length - 1; i += 1) {
      expect(lightSegs[i]!.path.at(-1)).toEqual(lightSegs[i + 1]!.path[0]);
    }

    // Equal timestamps fall back to index-based t without NaN
    const sameTsSegs = buildGradientSegments(makePoints(5, 1000, 0));
    expect(sameTsSegs).toHaveLength(16);
    for (const seg of sameTsSegs) {
      for (const [lng, lat] of seg.path) {
        expect(Number.isFinite(lng)).toBe(true);
        expect(Number.isFinite(lat)).toBe(true);
      }
    }
  });

  it("compresses person zoneActivity using state, home, smallest-radius geometry, and merges consecutive places newest-first", () => {
    const { snapshot } = createTestEntities();
    const alice = snapshot.allById.get("person.alice")!;
    const baseMs = Date.parse("2026-12-15T08:00:00Z");

    const entries = normalizeHistoryEntries([
      // 08:00 -> home via state
      { s: "home", a: {}, lu: baseMs / 1000 },
      // 08:20 -> still home geometrically even though state says not_home (merges with 08:00)
      { s: "not_home", a: { latitude: 39.90622, longitude: 116.39128 }, lu: (baseMs + 20 * 60_000) / 1000 },
      // 09:00 -> away
      { s: "not_home", a: { latitude: 39.92, longitude: 116.42 }, lu: (baseMs + 60 * 60_000) / 1000 },
      // 09:15 -> still away (merges with 09:00)
      { s: "not_home", a: { latitude: 39.93, longitude: 116.43 }, lu: (baseMs + 75 * 60_000) / 1000 },
      // 09:30 -> inside both zone.campus (r=400) and zone.work (r=80); smallest radius wins
      { s: "not_home", a: { latitude: 39.9501, longitude: 116.4501 }, lu: (baseMs + 90 * 60_000) / 1000 },
      // 11:00 -> state matches zone name "园区"
      { s: "园区", a: {}, lu: (baseMs + 180 * 60_000) / 1000 },
    ]);

    const nowMs = baseMs + 240 * 60_000;
    const activity = compressZoneActivity({
      entity: alice,
      entries,
      zones: snapshot.zones,
      nowMs,
    });

    expect(activity).toHaveLength(4);
    expect(activity.map((item) => item.label)).toEqual(["园区", "公司", "离家", "家"]);
    expect(activity[0]!.isCurrent).toBe(true);
    expect(activity[0]!.durationMs).toBe(60 * 60_000);
    expect(activity[1]!.zoneId).toBe("zone.work");
    expect(activity[1]!.durationMs).toBe(90 * 60_000);
    expect(activity[2]!.zoneId).toBeNull();
    expect(activity[2]!.durationMs).toBe(30 * 60_000);
    expect(activity[3]!.zoneId).toBe("zone.home");
    expect(activity[3]!.durationMs).toBe(60 * 60_000);
  });

  it("compresses zone occupancy transitions from attributes.persons and numeric state newest-first", () => {
    const { snapshot } = createTestEntities();
    const homeZone: ParsedMapEntity = snapshot.allById.get("zone.home")!;
    const baseSec = Date.parse("2026-12-15T08:00:00Z") / 1000;

    const entries = normalizeHistoryEntries([
      { s: "2", a: { persons: ["person.bob", "person.alice"] }, lu: baseSec },
      // Reordered identical snapshot merges
      { s: "2", a: { persons: ["person.alice", "person.bob"] }, lu: baseSec + 600 },
      { s: "0", a: { persons: [] }, lu: baseSec + 1800 },
      // Numeric fallback without persons attribute
      { s: "1", a: {}, lu: baseSec + 3600 },
    ]);

    const activity = compressZoneActivity({
      entity: homeZone,
      entries,
      zones: snapshot.zones,
      nowMs: (baseSec + 5400) * 1000,
      entityNames: { "person.alice": "Alice", "person.bob": "Bob" },
    });

    expect(activity).toHaveLength(3);
    expect(activity[0]!.label).toBe("1 人");
    expect(activity[0]!.isCurrent).toBe(true);
    expect(activity[0]!.durationMs).toBe(1_800_000);
    expect(activity[1]!.label).toBe("此地无人");
    expect(activity[1]!.durationMs).toBe(1_800_000);
    expect(activity[2]!.label).toBe("2 人（Alice、Bob）");
    expect(activity[2]!.durationMs).toBe(1_800_000);
  });

  it("coalesces sub-45s transient empty/away sandwich blips while preserving real departures", () => {
    const { snapshot } = createTestEntities();
    const homeZone: ParsedMapEntity = snapshot.allById.get("zone.home")!;
    const alice = snapshot.allById.get("person.alice")!;
    const baseSec = Date.parse("2026-12-15T08:00:00Z") / 1000;

    // Zone occupancy: repeated 15s and 30s empty blips collapse into one stay; 60s departure stays split.
    const zoneEntries = normalizeHistoryEntries([
      { s: "1", a: { persons: ["person.alice"] }, lu: baseSec },
      { s: "0", a: { persons: [] }, lu: baseSec + 60 },
      { s: "1", a: { persons: ["person.alice"] }, lu: baseSec + 75 },
      { s: "0", a: { persons: [] }, lu: baseSec + 180 },
      { s: "1", a: { persons: ["person.alice"] }, lu: baseSec + 210 },
      { s: "0", a: { persons: [] }, lu: baseSec + 300 },
      { s: "1", a: { persons: ["person.alice"] }, lu: baseSec + 360 },
    ]);
    const zoneAct = compressZoneActivity({
      entity: homeZone,
      entries: zoneEntries,
      zones: snapshot.zones,
      nowMs: (baseSec + 600) * 1000,
      entityNames: { "person.alice": "Alice" },
    });
    expect(zoneAct.map((entry) => entry.label)).toEqual([
      "1 人（Alice）",
      "此地无人",
      "1 人（Alice）",
    ]);
    expect(zoneAct[1]!.durationMs).toBe(60_000);
    expect(zoneAct[2]!.startMs).toBe(baseSec * 1000);
    expect(zoneAct[2]!.endMs).toBe((baseSec + 300) * 1000);

    // Numeric count:0 sandwich < 45s collapses too.
    const countAct = compressZoneActivity({
      entity: homeZone,
      entries: normalizeHistoryEntries([
        { s: "2", a: {}, lu: baseSec },
        { s: "0", a: {}, lu: baseSec + 120 },
        { s: "2", a: {}, lu: baseSec + 140 },
      ]),
      zones: snapshot.zones,
      nowMs: (baseSec + 300) * 1000,
    });
    expect(countAct).toHaveLength(1);
    expect(countAct[0]!.label).toBe("2 人");

    // Person away: 20s not_home blip collapses; 60s not_home departure remains.
    const personAct = compressZoneActivity({
      entity: alice,
      entries: normalizeHistoryEntries([
        { s: "home", a: {}, lu: baseSec },
        { s: "not_home", a: {}, lu: baseSec + 100 },
        { s: "home", a: {}, lu: baseSec + 120 },
        { s: "not_home", a: {}, lu: baseSec + 200 },
        { s: "home", a: {}, lu: baseSec + 260 },
      ]),
      zones: snapshot.zones,
      nowMs: (baseSec + 500) * 1000,
    });
    expect(personAct.map((entry) => entry.label)).toEqual(["家", "离家", "家"]);
    expect(personAct[1]!.durationMs).toBe(60_000);
    expect(personAct[2]!.durationMs).toBe(200_000);
  });

  it("interpolates track coordinates with binary search and formats time/duration", () => {
    expect(interpolateTrackAtTime([], 1000)).toBeNull();

    const points = makePoints(3, 10_000, 10_000); // 10_000, 20_000, 30_000
    expect(interpolateTrackAtTime(points, 5_000)!.timestampMs).toBe(10_000);
    expect(interpolateTrackAtTime(points, 50_000)!.timestampMs).toBe(30_000);

    const mid = interpolateTrackAtTime(points, 15_000)!;
    expect(mid.gcjLng).toBeCloseTo((points[0]!.gcjLng + points[1]!.gcjLng) / 2, 8);
    expect(mid.gcjLat).toBeCloseTo((points[0]!.gcjLat + points[1]!.gcjLat) / 2, 8);
    expect(mid.zoneId).toBe("zone.home");

    const sampleTime = new Date(2026, 11, 15, 8, 5, 0).getTime();
    expect(formatTimeHm(sampleTime)).toBe("08:05");
    expect(formatDurationZh(0)).toBe("0分钟");
    expect(formatDurationZh(25_000)).toBe("<1分钟");
    expect(formatDurationZh(15 * 60_000)).toBe("15分钟");
    expect(formatDurationZh(90 * 60_000)).toBe("1小时30分钟");
    expect(formatDurationZh(2 * 3_600_000)).toBe("2小时");
    expect(formatDurationZh(26 * 3_600_000)).toBe("1天2小时");
  });

  it("paces playback by moving distance, compresses long stationary dwells, and slices gradient segments by distance", () => {
    const startMs = Date.parse("2026-12-20T00:00:00Z");
    const homeLng = 116.39;
    const homeLat = 39.9;
    const officeLng = 116.484; // ~8.0 km east of home at 39.9N
    const officeLat = 39.9;

    const pts: HistoryTrackPoint[] = [];
    // 10 points stationary at home over 10 hours (<5m jitter).
    for (let i = 0; i < 10; i += 1) {
      const jitter = (i % 2 === 0 ? 1 : -1) * 0.00001;
      pts.push({
        timestampMs: startMs + i * 3_600_000,
        rawLng: homeLng + jitter,
        rawLat: homeLat,
        gcjLng: homeLng + jitter,
        gcjLat: homeLat,
        wgsLng: homeLng + jitter,
        wgsLat: homeLat,
        state: "home",
        zoneId: "zone.home",
        zoneLabel: "Home",
      });
    }
    // 6 points moving ~8 km east over 15 minutes.
    const tripStartMs = startMs + 10 * 3_600_000;
    for (let i = 1; i <= 6; i += 1) {
      const ratio = i / 6;
      const lng = homeLng + (officeLng - homeLng) * ratio;
      pts.push({
        timestampMs: tripStartMs + i * 150_000,
        rawLng: lng,
        rawLat: officeLat,
        gcjLng: lng,
        gcjLat: officeLat,
        wgsLng: lng,
        wgsLat: officeLat,
        state: i === 6 ? "Office" : "not_home",
        zoneId: i === 6 ? "zone.work" : null,
        zoneLabel: i === 6 ? "Office" : null,
      });
    }
    // 8 points stationary at office over 8 hours (<5m jitter).
    const officeStartMs = tripStartMs + 6 * 150_000;
    for (let i = 1; i <= 8; i += 1) {
      const jitter = (i % 2 === 0 ? 1 : -1) * 0.00001;
      pts.push({
        timestampMs: officeStartMs + i * 3_600_000,
        rawLng: officeLng + jitter,
        rawLat: officeLat,
        gcjLng: officeLng + jitter,
        gcjLat: officeLat,
        wgsLng: officeLng + jitter,
        wgsLat: officeLat,
        state: "Office",
        zoneId: "zone.work",
        zoneLabel: "Office",
      });
    }

    const schedule = buildPlaybackSchedule(pts);
    const homeEndProgress = schedule.cumProgress[9]!;
    const tripEndProgress = schedule.cumProgress[15]!;
    const movingShare = tripEndProgress - homeEndProgress;
    const dwellShare = homeEndProgress + (1 - tripEndProgress);

    expect(schedule.totalDistanceMeters).toBeGreaterThan(7500);
    expect(dwellShare).toBeLessThan(0.12);
    expect(movingShare).toBeGreaterThan(0.88);

    // Round-trip progressForTimestamp <-> interpolateTrackAtProgress on trip start, midpoint, and end.
    for (const ts of [tripStartMs, tripStartMs + 450_000, officeStartMs]) {
      const p = progressForTimestamp(pts, ts, schedule);
      const sample = interpolateTrackAtProgress(pts, p, schedule)!;
      expect(Math.abs(sample.timestampMs - ts)).toBeLessThan(1000);
    }
    const midTrip = interpolateTrackAtProgress(pts, (homeEndProgress + tripEndProgress) / 2, schedule)!;
    expect(midTrip.gcjLng).toBeGreaterThan(homeLng + 0.04);
    expect(midTrip.gcjLng).toBeLessThan(officeLng - 0.04);

    // Gradient segments spread across the 8 km path instead of bunching at home.
    const segments = buildGradientSegments(pts);
    expect(segments.length).toBeGreaterThanOrEqual(16);
    expect(segments.length).toBeLessThanOrEqual(24);
    const midSeg = segments[Math.floor(segments.length / 2)]!;
    const midSegLng = midSeg.path[0]![0];
    expect(midSegLng).toBeGreaterThan(homeLng + 0.035);
    expect(midSegLng).toBeLessThan(officeLng - 0.035);
  });

  it("splits a single-point non-zone turnaround stop into separate legs", () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const fromM = (ts: number, x: number, y: number): HistoryTrackPoint => ({
      timestampMs: ts,
      rawLng: 116.3 + x / mLng,
      rawLat: 39.9 + y / mLat,
      gcjLng: 116.3 + x / mLng,
      gcjLat: 39.9 + y / mLat,
      wgsLng: 116.3 + x / mLng,
      wgsLat: 39.9 + y / mLat,
      state: "not_home",
      zoneId: null,
      zoneLabel: null,
    });
    const pts = [
      fromM(t0, 0, 0),
      fromM(t0 + 60_000, 1000, 0),
      // 5 min wait at turnaround before the track returns west (>120 deg reversal, >=400 m arms).
      fromM(t0 + 360_000, 200, 50),
      fromM(t0 + 420_000, -400, 50),
    ];
    const legs = splitTrackIntoLegs(pts);
    expect(legs).toHaveLength(2);
    expect(legs[0]!.distanceMeters).toBeGreaterThan(990);
    expect(legs[1]!.distanceMeters).toBeGreaterThan(800);
  });

  it("extends arriving legs to the settled indoor dwell point and starts departing legs from it", () => {
    const t0 = 1_700_000_000_000;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.9 * Math.PI) / 180);
    const homeLng = 116.39;
    const homeLat = 39.9;
    const fromM = (ts: number, x: number, y: number, extra: Partial<HistoryTrackPoint> = {}): HistoryTrackPoint => ({
      timestampMs: ts,
      rawLng: homeLng + x / mLng,
      rawLat: homeLat + y / mLat,
      gcjLng: homeLng + x / mLng,
      gcjLat: homeLat + y / mLat,
      wgsLng: homeLng + x / mLng,
      wgsLat: homeLat + y / mLat,
      state: extra.zoneId ? "home" : "not_home",
      zoneId: null,
      zoneLabel: null,
      ...extra,
    });

    // 1. Stay of >= 5 min: gate entry 190 m south, then indoor fix at center (acc 7), then exit back past gate.
    const stayPts = [
      fromM(t0, 0, -600, { gpsAccuracy: 15 }),
      fromM(t0 + 60_000, 0, -190, { zoneId: "zone.home", zoneLabel: "家", gpsAccuracy: 22 }),
      fromM(t0 + 420_000, 0, 0, { zoneId: "zone.home", zoneLabel: "家", gpsAccuracy: 7 }),
      fromM(t0 + 720_000, 2, 1, { zoneId: "zone.home", zoneLabel: "家", gpsAccuracy: 7 }),
      fromM(t0 + 960_000, 0, -190, { zoneId: "zone.home", zoneLabel: "家", gpsAccuracy: 20 }),
      fromM(t0 + 1_020_000, 0, -600, { gpsAccuracy: 15 }),
    ];
    const stayLegs = splitTrackIntoLegs(stayPts);
    expect(stayLegs).toHaveLength(2);
    const arrEnd = stayLegs[0]!.points.at(-1)!;
    const depStart = stayLegs[1]!.points[0]!;
    expect(haversineDistanceMeters(arrEnd.gcjLng, arrEnd.gcjLat, homeLng, homeLat)).toBeLessThan(5);
    expect(arrEnd.timestampMs - (t0 + 60_000)).toBeGreaterThan(0);
    expect(arrEnd.timestampMs - (t0 + 60_000)).toBeLessThan(120_000);
    expect(haversineDistanceMeters(depStart.gcjLng, depStart.gcjLat, homeLng, homeLat)).toBeLessThan(5);

    // 2. Terminal zone stay (< 5 min): still reaches settled indoor center at end of history window.
    const termPts = [
      fromM(t0, 0, -600, { gpsAccuracy: 15 }),
      fromM(t0 + 60_000, 0, -190, { zoneId: "zone.home", zoneLabel: "家", gpsAccuracy: 22 }),
      fromM(t0 + 150_000, 0, 0, { zoneId: "zone.home", zoneLabel: "家", gpsAccuracy: 7 }),
    ];
    const termLegs = splitTrackIntoLegs(termPts);
    expect(termLegs).toHaveLength(1);
    const termEnd = termLegs[0]!.points.at(-1)!;
    expect(haversineDistanceMeters(termEnd.gcjLng, termEnd.gcjLat, homeLng, homeLat)).toBeLessThan(5);
    expect(termEnd.timestampMs - (t0 + 60_000)).toBeLessThan(120_000);
  });

  it("appends a live settled entity coordinate in the same dwell >= 12 m away and ignores out-of-dwell updates", async () => {
    const mLat = 111_320;
    const mLng = mLat * Math.cos((39.906217 * Math.PI) / 180);
    const gateLat = 39.906217 - 150 / mLat;
    const settledLat = 39.906217;
    const settledLng = 116.391275;
    const nowMs = Date.parse("2026-12-15T10:05:00Z");
    const histTsSec = Date.parse("2026-12-15T10:00:00Z") / 1000;

    const { hass, snapshot } = createTestEntities();
    hass.states["person.alice"] = {
      ...hass.states["person.alice"]!,
      state: "home",
      attributes: {
        friendly_name: "Alice",
        latitude: settledLat,
        longitude: settledLng,
        gps_accuracy: 7,
      },
      last_updated: "2026-12-15T10:02:00Z",
    };
    const aliceSameDwell = parseEntities(hass, { show_all: true }).allById.get("person.alice")!;
    const callWS = vi.fn(async () => ({
      "person.alice": [
        { s: "not_home", a: { latitude: gateLat - 500 / mLat, longitude: settledLng }, lu: histTsSec - 120 },
        { s: "home", a: { latitude: gateLat, longitude: settledLng, gps_accuracy: 25 }, lu: histTsSec },
      ],
    }));

    const res = await fetchEntityHistory({
      hass: { ...hass, callWS: callWS as unknown as HomeAssistant["callWS"] },
      entity: aliceSameDwell,
      zones: snapshot.zones,
      hoursToShow: 6,
      nowMs,
    });
    expect(res.points).toHaveLength(3);
    const [expGcjLng, expGcjLat] = wgs84ToGcj02(settledLng, settledLat);
    expect(res.points.at(-1)!.gcjLng).toBeCloseTo(expGcjLng, 6);
    expect(res.points.at(-1)!.gcjLat).toBeCloseTo(expGcjLat, 6);
    expect(res.points.at(-1)!.timestampMs).toBe(Date.parse("2026-12-15T10:02:00Z"));
    expect(res.points.at(-1)!.zoneId).toBe("zone.home");

    // Out-of-dwell live coordinate (~2 km east) must not be appended.
    hass.states["person.alice"] = {
      ...hass.states["person.alice"]!,
      state: "not_home",
      attributes: {
        friendly_name: "Alice",
        latitude: settledLat,
        longitude: settledLng + 2000 / mLng,
        gps_accuracy: 10,
      },
      last_updated: "2026-12-15T10:02:00Z",
    };
    const aliceAway = parseEntities(hass, { show_all: true }).allById.get("person.alice")!;
    const resAway = await fetchEntityHistory({
      hass: { ...hass, callWS: callWS as unknown as HomeAssistant["callWS"] },
      entity: aliceAway,
      zones: snapshot.zones,
      hoursToShow: 6,
      nowMs,
    });
    expect(resAway.points).toHaveLength(2);
  });
});

describe("AmapTrackLayer", () => {
  it("renders directional polylines, updates playback marker in place via setPosition, and cleans up via map.remove", () => {
    const polylineInstances: Array<{ opts: Record<string, unknown>; setMap: ReturnType<typeof vi.fn> }> = [];
    const markerInstances: Array<{
      opts: Record<string, unknown>;
      setPosition: ReturnType<typeof vi.fn>;
      setMap: ReturnType<typeof vi.fn>;
    }> = [];

    class MockPolyline {
      opts: Record<string, unknown>;
      setMap = vi.fn();
      on = vi.fn();
      off = vi.fn();
      constructor(opts: Record<string, unknown>) {
        this.opts = opts;
        polylineInstances.push(this);
      }
    }

    class MockMarker {
      opts: Record<string, unknown>;
      setPosition = vi.fn();
      setMap = vi.fn();
      on = vi.fn();
      off = vi.fn();
      constructor(opts: Record<string, unknown>) {
        this.opts = opts;
        markerInstances.push(this);
      }
    }

    const add = vi.fn();
    const remove = vi.fn();
    const mockMap = { add, remove } as unknown as AMapMap;
    const mockAmap = {
      Polyline: MockPolyline,
      Marker: MockMarker,
    } as unknown as AMapNamespace;

    const layer = new AmapTrackLayer();
    const segments = buildGradientSegments(makePoints(20));
    layer.setTrack(mockAmap, mockMap, segments);

    expect(polylineInstances).toHaveLength(19);
    expect(polylineInstances[0]!.opts.showDir).toBe(true);
    expect(polylineInstances[0]!.opts.strokeWeight).toBe(5);
    expect(polylineInstances[0]!.opts.strokeOpacity).toBe(0.86);
    expect(polylineInstances[0]!.opts.isOutline).toBe(true);
    expect(polylineInstances[0]!.opts.borderWeight).toBe(1.5);
    expect(polylineInstances[0]!.opts.lineJoin).toBe("round");
    expect(polylineInstances[0]!.opts.lineCap).toBe("round");
    expect(polylineInstances[0]!.opts.zIndex).toBe(55);
    expect(polylineInstances[18]!.opts.zIndex).toBe(73);
    expect(polylineInstances[0]!.opts.extData).toBe("track:segment");
    expect(add).toHaveBeenCalledTimes(1);

    // Replacing track removes previous polylines via map.remove without setMap(null)
    layer.setTrack(mockAmap, mockMap, segments.slice(0, 2));
    expect(remove).toHaveBeenCalledWith(polylineInstances.slice(0, 19));
    for (const poly of polylineInstances) {
      expect(poly.setMap).not.toHaveBeenCalled();
    }

    // Playback marker creation and in-place setPosition updates
    layer.setPlaybackSample(mockAmap, mockMap, {
      timestampMs: 1000,
      gcjLng: 116.4,
      gcjLat: 39.9,
      state: "not_home",
      zoneId: null,
      zoneLabel: null,
    });
    expect(markerInstances).toHaveLength(1);
    expect(markerInstances[0]!.opts.anchor).toBe("center");
    expect(markerInstances[0]!.opts.zIndex).toBe(180);
    expect(markerInstances[0]!.opts.extData).toBe("track:playback");

    layer.setPlaybackSample(mockAmap, mockMap, {
      timestampMs: 2000,
      gcjLng: 116.41,
      gcjLat: 39.91,
      state: "not_home",
      zoneId: null,
      zoneLabel: null,
    });
    expect(markerInstances).toHaveLength(1);
    expect(markerInstances[0]!.setPosition).toHaveBeenCalledWith([116.41, 39.91]);

    // Clearing removes polylines and marker via map.remove
    layer.clear(mockMap);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(markerInstances[0]!.setMap).not.toHaveBeenCalled();

    // Passing null sample removes playback marker
    layer.setPlaybackSample(mockAmap, mockMap, {
      timestampMs: 3000,
      gcjLng: 116.42,
      gcjLat: 39.92,
      state: "not_home",
      zoneId: null,
      zoneLabel: null,
    });
    expect(markerInstances).toHaveLength(2);
    layer.setPlaybackSample(mockAmap, mockMap, null);
    expect(remove).toHaveBeenLastCalledWith(markerInstances[1]);
  });

  it("styles multi-leg tracks with dimmed older legs, focused leg soloing, and in-place style updates", () => {
    const leg0Pts = makePoints(6, 1_700_000_000_000, 60_000);
    const leg1Pts = makePoints(6, 1_700_003_600_000, 60_000);
    const legs: HistoryTripLeg[] = [
      { index: 0, startMs: leg0Pts[0]!.timestampMs, endMs: leg0Pts[5]!.timestampMs, distanceMeters: 1200, points: leg0Pts },
      { index: 1, startMs: leg1Pts[0]!.timestampMs, endMs: leg1Pts[5]!.timestampMs, distanceMeters: 1200, points: leg1Pts },
    ];

    const defaultSegs = buildLegTrackSegments(legs, { isDark: true });
    const olderSegs = defaultSegs.filter((s) => s.legIndex === 0);
    const latestSegs = defaultSegs.filter((s) => s.legIndex === 1);
    expect(olderSegs.length).toBeGreaterThanOrEqual(2);
    expect(latestSegs.length).toBeGreaterThanOrEqual(2);
    expect(olderSegs.every((s) => s.showDir === false && s.strokeOpacity === 0.4)).toBe(true);
    expect(latestSegs.every((s) => s.showDir === true && s.strokeOpacity === 0.86)).toBe(true);

    const focusedSegs = buildLegTrackSegments(legs, { isDark: true, focusedLegIndex: 0 });
    expect(focusedSegs.filter((s) => s.legIndex === 0).every((s) => s.showDir === true && s.strokeOpacity === 0.86)).toBe(true);
    expect(focusedSegs.filter((s) => s.legIndex === 1).every((s) => s.showDir === false && s.strokeOpacity === 0.15)).toBe(true);

    const midTs = Math.round((leg1Pts[0]!.timestampMs + leg1Pts[5]!.timestampMs) / 2);
    const playSegs = buildLegTrackSegments(legs, { isDark: true, activeTimestampMs: midTs });
    expect(playSegs.some((s) => s.legIndex === 1 && s.strokeOpacity === 0.9)).toBe(true);
    expect(playSegs.some((s) => s.legIndex === 1 && s.strokeOpacity === 0.32 && s.showDir === false)).toBe(true);

    const setOptionsCalls: Array<Record<string, unknown>> = [];
    class MockPolyline {
      setOptions = (opts: Record<string, unknown>) => setOptionsCalls.push(opts);
    }
    const mockMap = { add: vi.fn(), remove: vi.fn() } as unknown as AMapMap;
    const mockAmap = { Polyline: MockPolyline } as unknown as AMapNamespace;
    const layer = new AmapTrackLayer();
    layer.setTrack(mockAmap, mockMap, defaultSegs);
    layer.updateSegmentStyles(focusedSegs);
    expect(setOptionsCalls).toHaveLength(focusedSegs.length);
    expect(setOptionsCalls[0]!.showDir).toBe(true);
    expect(setOptionsCalls[0]!.strokeStyle).toBe("solid");
    expect(layer.getPolylinesForLeg(0)).toHaveLength(olderSegs.length);
    expect(layer.getPolylinesForLeg(1)).toHaveLength(latestSegs.length);

    // Blackout gap segments (>3500 m and >8 min) render continuous solid translucent ribbons with 0.48 opacity.
    const gapBase = 1_700_000_000_000;
    const gapAnchors: HistoryTrackPoint[] = [
      { ...makePoints(1, gapBase, 0)[0]!, gcjLng: 116.3, gcjLat: 39.9 },
      { ...makePoints(1, gapBase + 60_000, 0)[0]!, gcjLng: 116.306, gcjLat: 39.9 },
      { ...makePoints(1, gapBase + 25 * 60_000, 0)[0]!, gcjLng: 116.364, gcjLat: 39.9 },
    ];
    const gapSegs = buildLegTrackSegments([
      {
        index: 0,
        startMs: gapBase,
        endMs: gapBase + 25 * 60_000,
        distanceMeters: 5470,
        anchors: gapAnchors,
        points: gapAnchors,
      },
    ]);
    const gapOnly = gapSegs.filter((s) => s.confidence === "gap");
    const solid = gapSegs.filter((s) => s.confidence !== "gap");
    expect(gapOnly.length).toBeGreaterThan(0);
    expect(solid.length).toBeGreaterThan(0);
    expect(gapOnly.every((s) => s.strokeStyle === "solid" && s.strokeDasharray === undefined && s.strokeWeight === 4.4 && s.strokeOpacity === 0.48 && s.isOutline === false && s.borderWeight === 0 && s.showDir === false)).toBe(true);

    const created: Array<Record<string, unknown>> = [];
    const updated: Array<Record<string, unknown>> = [];
    class StylePolyline {
      constructor(opts: Record<string, unknown>) {
        created.push(opts);
      }
      setOptions = (opts: Record<string, unknown>) => updated.push(opts);
    }
    const gapLayer = new AmapTrackLayer();
    gapLayer.setTrack({ Polyline: StylePolyline } as unknown as AMapNamespace, mockMap, gapSegs);
    expect(created.every((o) => o.strokeStyle === "solid" && o.strokeDasharray === undefined)).toBe(true);
    expect(created.some((o) => o.strokeOpacity === 0.48)).toBe(true);
    gapLayer.updateSegmentStyles(gapSegs);
    expect(updated).toHaveLength(0);
    gapLayer.updateSegmentStyles(gapSegs.map((s) => ({ ...s, strokeOpacity: 0.86 })));
    gapLayer.updateSegmentStyles(gapSegs);
    expect(updated.some((o) => o.strokeOpacity === 0.48)).toBe(true);
  });

  it("mounts AMap.CustomLayer canvas with one invisible bounds polyline per leg and cleans up on clear", () => {
    const polyOpts: Array<Record<string, unknown>> = [];
    const customLayers: Array<{ canvas: HTMLCanvasElement; opts: Record<string, unknown>; setMap: ReturnType<typeof vi.fn>; render?: () => void }> = [];
    function MockPolyline(opts: Record<string, unknown>) {
      polyOpts.push(opts);
    }
    class MockCustomLayer {
      setMap = vi.fn();
      show = vi.fn();
      hide = vi.fn();
      render?: () => void;
      constructor(public canvas: HTMLCanvasElement, public opts: Record<string, unknown>) {
        customLayers.push(this);
      }
    }
    const add = vi.fn();
    const remove = vi.fn();
    const mockMap = {
      add,
      remove,
      getZoom: () => 13,
      getCenter: () => ({ getLng: () => 116.4, getLat: () => 39.9 }),
      getSize: () => ({ width: 800, height: 600, getWidth: () => 800, getHeight: () => 600 }),
      lngLatToPixel: () => ({ x: 0, y: 0 }),
      pixelToLngLat: () => ({ getLng: () => 116.4, getLat: () => 39.9 }),
    } as unknown as AMapMap;
    const mockAmap = { Polyline: MockPolyline, CustomLayer: MockCustomLayer } as unknown as AMapNamespace;
    const leg0Pts = makePoints(4, 1_700_000_000_000, 60_000);
    const leg1Pts = makePoints(4, 1_700_003_600_000, 60_000);
    const legs: HistoryTripLeg[] = [
      { index: 0, startMs: leg0Pts[0]!.timestampMs, endMs: leg0Pts[3]!.timestampMs, distanceMeters: 800, points: leg0Pts },
      { index: 1, startMs: leg1Pts[0]!.timestampMs, endMs: leg1Pts[3]!.timestampMs, distanceMeters: 800, points: leg1Pts },
    ];
    const layer = new AmapTrackLayer();
    layer.setTrack(mockAmap, mockMap, buildLegTrackSegments(legs), undefined, true, undefined, { legs, isDark: true });

    expect(customLayers).toHaveLength(1);
    expect(customLayers[0]!.canvas.getAttribute("data-track-canvas")).toBe("true");
    expect(customLayers[0]!.opts.zIndex).toBe(65);
    expect(customLayers[0]!.opts.alwaysRender).toBe(true);
    expect(polyOpts).toHaveLength(2);
    expect(polyOpts.every((o) => o.strokeOpacity === 0 && o.extData === "track:leg-bounds")).toBe(true);
    expect(layer.getPolylinesForLeg(0)).toHaveLength(1);
    expect(layer.getPolylinesForLeg(1)).toHaveLength(1);

    layer.clear(mockMap);
    expect(remove).toHaveBeenCalledWith(customLayers[0]);
    expect(customLayers[0]!.setMap).toHaveBeenCalledWith(null);
    expect(layer.getPolylinesForLeg(0)).toHaveLength(0);
    expect(layer.getPolylinesForLeg(1)).toHaveLength(0);
  });

  it("renders primary and secondary anchor dots with tooltips and click callbacks", () => {
    const markerInstances: Array<{
      opts: Record<string, unknown>;
      handlers: Map<string, () => void>;
    }> = [];
    function MockPolyline() {}
    class MockMarker {
      opts: Record<string, unknown>;
      handlers = new Map<string, () => void>();
      constructor(opts: Record<string, unknown>) {
        this.opts = opts;
        markerInstances.push(this);
      }
      on(name: string, fn: () => void) {
        this.handlers.set(name, fn);
      }
    }
    const mockMap = { add: vi.fn(), remove: vi.fn() } as unknown as AMapMap;
    const mockAmap = { Polyline: MockPolyline, Marker: MockMarker } as unknown as AMapNamespace;
    const pts = makePoints(3, Date.now() - 180_000, 60_000).map((p, i) => ({
      ...p,
      gpsAccuracy: i === 2 ? 12 : 25,
      speedMps: i === 2 ? 10 : 0.1,
    }));
    const onAnchorClick = vi.fn();
    const layer = new AmapTrackLayer();
    layer.setTrack(
      mockAmap,
      mockMap,
      buildGradientSegments(pts),
      [
        { point: pts[0]!, primary: false },
        { point: pts[1]!, primary: true },
        { point: pts[2]!, primary: true },
      ],
      true,
      onAnchorClick,
    );

    expect(markerInstances).toHaveLength(3);
    const secondaryEl = markerInstances[0]!.opts.content as HTMLElement;
    const primaryEl = markerInstances[2]!.opts.content as HTMLElement;
    expect(secondaryEl.getAttribute("data-anchor-primary")).toBe("false");
    expect(markerInstances[0]!.opts.zIndex).toBe(86);
    expect(primaryEl.getAttribute("data-anchor-primary")).toBe("true");
    expect(markerInstances[2]!.opts.zIndex).toBe(92);
    expect(markerInstances[2]!.opts.clickable).toBe(true);
    expect(primaryEl.title).toContain("实测上报");
    expect(primaryEl.title).toContain("精度 ±12m");
    expect(primaryEl.title).toContain("36 km/h");

    primaryEl.dispatchEvent(new Event("click", { bubbles: true }));
    // Duplicate marker callback within 50 ms calls onAnchorClick once.
    markerInstances[2]!.handlers.get("click")?.();
    expect(onAnchorClick).toHaveBeenCalledTimes(1);
    expect(onAnchorClick).toHaveBeenCalledWith(pts[2]);

    markerInstances[1]!.handlers.get("click")?.();
    expect(onAnchorClick).toHaveBeenCalledTimes(2);
    expect(onAnchorClick).toHaveBeenLastCalledWith(pts[1]);
  });

  it("computes circlePixelRadius and circleZoomFade thresholds cleanly", () => {
    const rLow = circlePixelRadius(39.98, 1400, 10.5);
    expect(rLow).toBeLessThan(28);
    expect(circleZoomFade(rLow)).toBe(0);
    expect(circleZoomFade(0)).toBe(0);
    expect(circleZoomFade(28)).toBe(0);
    expect(circleZoomFade(33)).toBeCloseTo(0.5, 5);
    expect(circleZoomFade(38)).toBe(1);
    const rHigh = circlePixelRadius(39.98, 1400, 13);
    expect(rHigh).toBeGreaterThan(38);
    expect(circleZoomFade(rHigh)).toBe(1);
    // Keeps mPerPx positive near the poles.
    expect(Number.isFinite(circlePixelRadius(89, 500, 12))).toBe(true);
    expect(circlePixelRadius(89, 500, 12)).toBeGreaterThan(0);
  });

  it("hides anchor dots within 22 px of zone badges and restores them when separated", () => {
    const markerInstances: Array<{ opts: Record<string, unknown> }> = [];
    function MockPolyline() {}
    class MockMarker {
      opts: Record<string, unknown>;
      constructor(opts: Record<string, unknown>) {
        this.opts = opts;
        markerInstances.push(this);
      }
      on() {}
    }
    const pts = makePoints(2, Date.now() - 120_000, 60_000);
    const baseLng = pts[0]!.gcjLng;
    const baseLat = pts[0]!.gcjLat;
    let pxPerDeg = 10_000;
    const mockMapCtn = {
      add: vi.fn(),
      remove: vi.fn(),
      getZoom: () => 12,
      lngLatToContainer: ([lng, lat]: [number, number]) => ({
        x: (lng - baseLng) * pxPerDeg,
        y: (lat - baseLat) * pxPerDeg,
      }),
    } as unknown as AMapMap;
    const mockAmap = { Polyline: MockPolyline, Marker: MockMarker } as unknown as AMapNamespace;

    const layer = new AmapTrackLayer();
    layer.setTrack(
      mockAmap,
      mockMapCtn,
      buildGradientSegments(pts),
      [
        { point: pts[0]!, primary: true },
        { point: pts[1]!, primary: false },
      ],
      true,
    );

    const primaryEl = markerInstances[0]!.opts.content as HTMLElement;
    const secondaryEl = markerInstances[1]!.opts.content as HTMLElement;

    // A minimal map without projection methods makes no changes.
    layer.syncZoneClearance({ add: vi.fn(), remove: vi.fn() } as unknown as AMapMap, [[baseLng, baseLat]]);
    expect(primaryEl.hasAttribute("data-anchor-occluded")).toBe(false);

    // Distance is 0 px for primary and ~14.1 px for secondary, so both dots are occluded (< 22 px).
    layer.syncZoneClearance(mockMapCtn, [[baseLng, baseLat]]);
    expect(primaryEl.style.opacity).toBe("0");
    expect(primaryEl.style.pointerEvents).toBe("none");
    expect(primaryEl.getAttribute("data-anchor-occluded")).toBe("true");
    expect(secondaryEl.style.opacity).toBe("0");
    expect(secondaryEl.style.pointerEvents).toBe("none");
    expect(secondaryEl.getAttribute("data-anchor-occluded")).toBe("true");

    // A zone badge far from both dots restores primary and secondary.
    layer.syncZoneClearance(mockMapCtn, [[baseLng + 0.01, baseLat + 0.01]]);
    expect(primaryEl.style.opacity).toBe("1");
    expect(primaryEl.style.pointerEvents).toBe("auto");
    expect(primaryEl.hasAttribute("data-anchor-occluded")).toBe(false);
    expect(secondaryEl.style.opacity).toBe("0.78");
    expect(secondaryEl.style.pointerEvents).toBe("auto");
    expect(secondaryEl.hasAttribute("data-anchor-occluded")).toBe(false);

    // The lngLatToPixel fallback at higher zoom separates secondary by >= 22 px while primary stays occluded.
    pxPerDeg = 20_000;
    const mockMapPx = {
      add: vi.fn(),
      remove: vi.fn(),
      getZoom: () => 14,
      lngLatToPixel: ([lng, lat]: [number, number]) => ({
        x: (lng - baseLng) * pxPerDeg,
        y: (lat - baseLat) * pxPerDeg,
      }),
    } as unknown as AMapMap;
    layer.syncZoneClearance(mockMapPx, [[baseLng, baseLat]]);
    expect(primaryEl.getAttribute("data-anchor-occluded")).toBe("true");
    expect(secondaryEl.style.opacity).toBe("0.78");
    expect(secondaryEl.style.pointerEvents).toBe("auto");
    expect(secondaryEl.hasAttribute("data-anchor-occluded")).toBe(false);
  });

  it("occludes colliding lower-priority zone badges at low zoom and restores them after zoom in", async () => {
    const prevAmap = window.AMap;
    try {
      const markerEls = new Map<string, HTMLElement>();
      const listeners = new Map<string, Set<() => void>>();
      let pxPerDeg = 10_000;
      let zoom = 11;
      const baseLng = 116.39;
      const baseLat = 39.9;

      class StubMap {
        on(name: string, fn: () => void) {
          if (!listeners.has(name)) listeners.set(name, new Set());
          listeners.get(name)!.add(fn);
        }
        off(name: string, fn: () => void) {
          listeners.get(name)?.delete(fn);
        }
        getZoom() {
          return zoom;
        }
        lngLatToContainer([lng, lat]: [number, number]) {
          return { x: (lng - baseLng) * pxPerDeg, y: (baseLat - lat) * pxPerDeg };
        }
        add() {}
        remove() {}
        clearMap() {}
        destroy() {}
      }

      class StubMarker {
        constructor(opts: { content?: HTMLElement; extData?: unknown }) {
          if (opts.content instanceof HTMLElement && typeof opts.extData === "string") {
            markerEls.set(opts.extData, opts.content);
          }
        }
        on() {}
      }

      class StubCircle {
        setOptions() {}
      }

      window.AMap = {
        Map: StubMap,
        Marker: StubMarker,
        Circle: StubCircle,
        Pixel: class {
          constructor(public x: number, public y: number) {}
          getX() { return this.x; }
          getY() { return this.y; }
        },
        TileLayer: { Satellite: function Satellite() {}, RoadNet: function RoadNet() {}, Traffic: function Traffic() {} },
      } as unknown as AMapNamespace;

      const hass: HomeAssistant = {
        states: {
          "zone.home": {
            entity_id: "zone.home",
            state: "1",
            attributes: { friendly_name: "家", latitude: baseLat, longitude: baseLng, radius: 150, persons: ["person.alice"] },
            last_changed: "2026-12-15T00:00:00Z",
            last_updated: "2026-12-15T00:00:00Z",
          },
          "zone.passive_near": {
            entity_id: "zone.passive_near",
            state: "0",
            attributes: { friendly_name: "缓冲区", latitude: baseLat, longitude: baseLng + 0.002, radius: 120, passive: true },
            last_changed: "2026-12-15T00:00:00Z",
            last_updated: "2026-12-15T00:00:00Z",
          },
          "zone.above_stack": {
            entity_id: "zone.above_stack",
            state: "0",
            attributes: { friendly_name: "北侧点", latitude: baseLat + 0.0034, longitude: baseLng, radius: 100, passive: false },
            last_changed: "2026-12-15T00:00:00Z",
            last_updated: "2026-12-15T00:00:00Z",
          },
          "person.alice": {
            entity_id: "person.alice",
            state: "home",
            attributes: { friendly_name: "Alice", latitude: baseLat, longitude: baseLng },
            last_changed: "2026-12-15T00:00:00Z",
            last_updated: "2026-12-15T00:00:00Z",
          },
        },
      };
      const snapshot = parseEntities(hass, { show_all: true });
      const host = document.createElement("div");
      document.body.appendChild(host);
      const renderer = new AmapMapRenderer({}, new MapInitCircuitBreaker());
      await renderer.init({
        lightHost: host,
        amapKey: "test-key",
        mapStyle: "amap://styles/dark",
        viewMode: "2D",
        zoom,
        center: [baseLng, baseLat],
        clusterMarkers: false,
      });

      renderer.renderEntities({
        snapshot,
        activeTab: "people",
        selectedEntityId: null,
        config: { show_zone_radius: false, cluster_markers: false, theme_mode: "dark" },
        isDark: true,
      });

      const homeEl = markerEls.get("zone.home")!;
      const passiveEl = markerEls.get("zone.passive_near")!;
      const aboveStackEl = markerEls.get("zone.above_stack")!;
      // zone.home stays visible; passive badge (20 px away) and stack-colliding badge (at y - 34) hide.
      expect(homeEl.hasAttribute("data-zone-occluded")).toBe(false);
      expect(homeEl.style.opacity).not.toBe("0");
      expect(passiveEl.style.opacity).toBe("0");
      expect(passiveEl.style.pointerEvents).toBe("none");
      expect(passiveEl.getAttribute("data-zone-occluded")).toBe("true");
      expect(aboveStackEl.getAttribute("data-zone-occluded")).toBe("true");

      // Zoom in so both badges move at least 34 px away from zone.home and its occupant stack.
      zoom = 14;
      pxPerDeg = 25_000;
      for (const fn of Array.from(listeners.get("zoomchange") ?? [])) {
        fn();
      }
      expect(passiveEl.style.opacity).toBe("1");
      expect(passiveEl.style.pointerEvents).toBe("auto");
      expect(passiveEl.hasAttribute("data-zone-occluded")).toBe(false);
      expect(aboveStackEl.style.opacity).toBe("1");
      expect(aboveStackEl.hasAttribute("data-zone-occluded")).toBe(false);

      renderer.destroy();
    } finally {
      if (prevAmap === undefined) {
        delete window.AMap;
      } else {
        window.AMap = prevAmap;
      }
    }
  });
});

describe("<amap-timeline>", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders nothing when hoursToShow <= 0", async () => {
    const el = document.createElement("amap-timeline") as AmapTimeline;
    el.hoursToShow = 0;
    document.body.appendChild(el);
    await el.updateComplete;
    expect(el.shadowRoot?.querySelector(".card")).toBeNull();
  });

  it("stops pointerdown/touchstart propagation on slider, cycles speed, handles activity clicks, and plays/stops via rAF", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const cancelSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);

    const parent = document.createElement("div");
    const parentPointerSpy = vi.fn();
    const parentTouchSpy = vi.fn();
    parent.addEventListener("pointerdown", parentPointerSpy);
    parent.addEventListener("touchstart", parentTouchSpy);

    const el = document.createElement("amap-timeline") as AmapTimeline;
    const points = makePoints(10, 1_700_000_000_000, 60_000);
    el.entityId = "person.alice";
    el.hoursToShow = 24;
    el.points = points;
    el.zoneActivity = [
      {
        key: "zone:zone.home:1",
        zoneId: "zone.home",
        label: "家",
        zoneColor: "#03a9f4",
        startMs: points[0]!.timestampMs,
        endMs: points[5]!.timestampMs,
        durationMs: 300_000,
        isCurrent: false,
        gcjLng: points[0]!.gcjLng,
        gcjLat: points[0]!.gcjLat,
      },
    ];
    parent.appendChild(el);
    document.body.appendChild(parent);
    await el.updateComplete;

    // Hours selector emits history-hours-change
    const hoursEvents: HistoryHoursChangeDetail[] = [];
    el.addEventListener("history-hours-change", (e) => {
      hoursEvents.push((e as CustomEvent<HistoryHoursChangeDetail>).detail);
    });
    (el.shadowRoot!.querySelector('[data-hours="12"]') as HTMLButtonElement).click();
    expect(hoursEvents).toEqual([{ hours: 12 }]);

    // Slider stops pointerdown & touchstart propagation
    const slider = el.shadowRoot!.querySelector('[data-control="timeline-slider"]') as HTMLInputElement;
    slider.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    slider.dispatchEvent(new Event("touchstart", { bubbles: true, composed: true }));
    expect(parentPointerSpy).not.toHaveBeenCalled();
    expect(parentTouchSpy).not.toHaveBeenCalled();

    // Slider input emits interpolated sample at 50%
    const scrubSamples: TimelineSampleDetail[] = [];
    const onScrub = (e: Event) => {
      scrubSamples.push((e as CustomEvent<TimelineSampleDetail>).detail);
    };
    el.addEventListener("timeline-sample", onScrub);
    slider.value = "500";
    slider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(scrubSamples).toHaveLength(1);
    const expectedMidMs =
      points[0]!.timestampMs + (points[9]!.timestampMs - points[0]!.timestampMs) * 0.5;
    expect(scrubSamples[0]!.sample?.timestampMs).toBe(
      interpolateTrackAtProgress(points, 0.5)?.timestampMs,
    );
    expect(Math.abs((scrubSamples[0]!.sample?.timestampMs ?? 0) - expectedMidMs)).toBeLessThan(20);
    el.removeEventListener("timeline-sample", onScrub);

    // Light theme sets data-theme attribute
    el.darkMode = false;
    await el.updateComplete;
    expect(el.getAttribute("data-theme")).toBe("light");

    // Inline speed bar supports continuous slider, steppers, wheel, custom input, and dblclick reset without stopping playback.
    const speedBar = el.shadowRoot!.querySelector("[data-speed-bar]");
    expect(speedBar).not.toBeNull();
    expect(el.shadowRoot!.querySelector("[data-speed-menu]")).toBeNull();

    const speedBtn = el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement;
    const speedSlider = el.shadowRoot!.querySelector('[data-control="timeline-speed-slider"]') as HTMLInputElement;
    const speedDown = el.shadowRoot!.querySelector('[data-action="timeline-speed-down"]') as HTMLButtonElement;
    const speedUp = el.shadowRoot!.querySelector('[data-action="timeline-speed-up"]') as HTMLButtonElement;
    expect(speedBtn.textContent?.trim()).toBe("1×");
    expect(speedBar!.querySelectorAll("[data-speed]")).toHaveLength(0);
    expect(speedBar!.querySelector(".spt")).toBeNull();

    // Speed slider stops pointerdown & touchstart propagation
    speedSlider.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    speedSlider.dispatchEvent(new Event("touchstart", { bubbles: true, composed: true }));
    expect(parentPointerSpy).not.toHaveBeenCalled();
    expect(parentTouchSpy).not.toHaveBeenCalled();

    // Non-preset slider positions map smoothly to intermediate speeds (e.g. 1.35× and 0.35×)
    speedSlider.value = "487";
    speedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(speedBtn.textContent?.trim()).toBe("1.35×");
    expect(speedBtn.classList.contains("on")).toBe(true);

    speedSlider.value = "97";
    speedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(speedBtn.textContent?.trim()).toBe("0.35×");

    // Steppers adjust speed by tiered increments
    speedUp.click();
    await el.updateComplete;
    expect(speedBtn.textContent?.trim()).toBe("0.4×");
    speedDown.click();
    await el.updateComplete;
    expect(speedBtn.textContent?.trim()).toBe("0.35×");

    // Inline numeric input commits on Enter and blur, cancels on Escape
    speedBtn.click();
    await el.updateComplete;
    let speedInput = el.shadowRoot!.querySelector('[data-control="timeline-speed-input"]') as HTMLInputElement;
    expect(speedInput).not.toBeNull();
    speedInput.value = "2.75";
    speedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector('[data-control="timeline-speed-input"]')).toBeNull();
    expect((el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).textContent?.trim()).toBe("2.75×");

    (el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).click();
    await el.updateComplete;
    speedInput = el.shadowRoot!.querySelector('[data-control="timeline-speed-input"]') as HTMLInputElement;
    speedInput.value = "9.5";
    speedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await el.updateComplete;
    speedInput.dispatchEvent(new Event("blur"));
    await el.updateComplete;
    expect((el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).textContent?.trim()).toBe("2.75×");

    (el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).click();
    await el.updateComplete;
    speedInput = el.shadowRoot!.querySelector('[data-control="timeline-speed-input"]') as HTMLInputElement;
    speedInput.value = "1.65";
    speedInput.dispatchEvent(new Event("blur"));
    await el.updateComplete;
    expect((el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).textContent?.trim()).toBe("1.65×");

    // Wheel adjusts speed without propagating
    speedSlider.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }));
    await el.updateComplete;
    expect((el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).textContent?.trim()).toBe("1.75×");

    // Double-click resets speed to 1×
    speedSlider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect((el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).textContent?.trim()).toBe("1×");

    // Slider at 800 maps to 4× (0.25 * 2^(5 * 0.8) = 4)
    speedSlider.value = "800";
    speedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect((el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement).textContent?.trim()).toBe("4×");

    // Activity click emits timeline-sample and timeline-focus-point
    const samples: TimelineSampleDetail[] = [];
    const focusPoints: TimelineFocusPointDetail[] = [];
    el.addEventListener("timeline-sample", (e) => {
      samples.push((e as CustomEvent<TimelineSampleDetail>).detail);
    });
    el.addEventListener("timeline-focus-point", (e) => {
      focusPoints.push((e as CustomEvent<TimelineFocusPointDetail>).detail);
    });
    (el.shadowRoot!.querySelector(".act-row") as HTMLButtonElement).click();
    expect(samples).toHaveLength(1);
    expect(focusPoints).toHaveLength(1);
    expect(focusPoints[0]!.gcjLng).toBeCloseTo(points[0]!.gcjLng, 6);

    // Play with 4x speed (12s / 4 = 3s full span; dt clamped to <= 100ms)
    samples.length = 0;
    const playBtn = el.shadowRoot!.querySelector('[data-action="timeline-play"]') as HTMLButtonElement;
    playBtn.click();
    await el.updateComplete;
    expect(samples).toHaveLength(1); // initial frame
    expect(rafCallbacks.size).toBe(1);

    const stepRaf = (ts: number) => {
      const entries = Array.from(rafCallbacks.entries());
      rafCallbacks.clear();
      for (const [, cb] of entries) {
        cb(ts);
      }
    };

    // First callback establishes baseline frame time
    stepRaf(1000);
    // Large 5000ms gap clamps to 100ms -> progress += 400 / 12000 = 1/30
    stepRaf(6000);
    await el.updateComplete;
    expect(samples).toHaveLength(2);
    expect(Number(slider.value) || 0).toBeLessThan(1000);

    // Changing speed via slider during active playback keeps rAF running and updates rate live
    const prevVal = Number(slider.value);
    const liveSpeedSlider = el.shadowRoot!.querySelector('[data-control="timeline-speed-slider"]') as HTMLInputElement;
    liveSpeedSlider.value = "1000"; // 8×
    liveSpeedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(rafCallbacks.size).toBe(1);
    stepRaf(6100);
    await el.updateComplete;
    const delta8x = Number(slider.value) - prevVal;
    expect(delta8x).toBeGreaterThan(60); // 800 / 12000 * 1000 = 66.7

    // Restore 4× for completion check
    liveSpeedSlider.value = "800";
    liveSpeedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;

    // Advance steps of 100ms to reach 100% and auto-stop
    let now = 6100;
    for (let i = 0; i < 35 && rafCallbacks.size > 0; i += 1) {
      now += 100;
      stepRaf(now);
    }
    await el.updateComplete;
    expect(rafCallbacks.size).toBe(0);
    expect(slider.value).toBe("1000");

    // Reset stops and emits null sample
    (el.shadowRoot!.querySelector('[data-action="timeline-reset"]') as HTMLButtonElement).click();
    await el.updateComplete;
    expect(samples.at(-1)).toMatchObject({ sample: null });
    expect(slider.value).toBe("0");

    // Start playback again and verify entityId change + disconnect cancel rAF
    playBtn.click();
    await el.updateComplete;
    expect(rafCallbacks.size).toBe(1);
    el.entityId = "person.bob";
    await el.updateComplete;
    expect(cancelSpy).toHaveBeenCalled();

    playBtn.click();
    await el.updateComplete;
    el.remove();
    expect(cancelSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("advances at half rate on 0.5× and seeks on seekRequest updates", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafCallbacks.delete(id);
    });
    const stepRaf = (ts: number) => {
      const entries = Array.from(rafCallbacks.entries());
      rafCallbacks.clear();
      for (const [, cb] of entries) {
        cb(ts);
      }
    };

    const el = document.createElement("amap-timeline") as AmapTimeline;
    const points = makePoints(11, 1_700_000_000_000, 60_000);
    el.entityId = "person.alice";
    el.hoursToShow = 24;
    el.points = points;
    document.body.appendChild(el);
    await el.updateComplete;

    const slider = el.shadowRoot!.querySelector('[data-control="timeline-slider"]') as HTMLInputElement;
    const speedBtn = el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement;
    const playBtn = el.shadowRoot!.querySelector('[data-action="timeline-play"]') as HTMLButtonElement;

    // Advance 100 ms at 1×.
    playBtn.click();
    await el.updateComplete;
    stepRaf(1000);
    stepRaf(1100);
    await el.updateComplete;
    const delta1x = Number(slider.value);
    expect(delta1x).toBeGreaterThan(0);

    // Select 0.5× via the speed slider (0.25 * 2^(5 * 0.2) = 0.5) and reset to 0.
    playBtn.click();
    await el.updateComplete;
    (el.shadowRoot!.querySelector('[data-action="timeline-reset"]') as HTMLButtonElement).click();
    const speedSlider = el.shadowRoot!.querySelector('[data-control="timeline-speed-slider"]') as HTMLInputElement;
    speedSlider.value = "200";
    speedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(speedBtn.textContent?.trim()).toBe("0.5×");

    playBtn.click();
    await el.updateComplete;
    stepRaf(2000);
    stepRaf(2100);
    await el.updateComplete;
    const deltaHalf = Number(slider.value);
    expect(deltaHalf).toBeGreaterThan(0);
    expect(deltaHalf).toBeLessThan(delta1x);
    expect(Math.abs(deltaHalf * 2 - delta1x)).toBeLessThanOrEqual(2);

    // seekRequest moves slider to the matching anchor timestamp and emits timeline-sample.
    const samples: TimelineSampleDetail[] = [];
    el.addEventListener("timeline-sample", (e) => {
      samples.push((e as CustomEvent<TimelineSampleDetail>).detail);
    });
    el.seekRequest = { seq: 1, timestampMs: points[5]!.timestampMs };
    await el.updateComplete;
    expect(Number(slider.value)).toBeGreaterThan(400);
    expect(Number(slider.value)).toBeLessThan(600);
    expect(samples.at(-1)?.sample?.timestampMs).toBe(points[5]!.timestampMs);
  });

  it("renders zone mode as occupancy log without playback controls or 168px cap and explains stationary tracks", async () => {
    const el = document.createElement("amap-timeline") as AmapTimeline;
    el.entityId = "zone.home";
    el.isZone = true;
    el.hoursToShow = 24;
    el.points = [];
    el.zoneActivity = [
      {
        key: "occ:1",
        zoneId: "zone.home",
        label: "1 人（Sample User）",
        zoneColor: "#03a9f4",
        startMs: 1_700_000_000_000,
        endMs: 1_700_003_600_000,
        durationMs: 3_600_000,
        isCurrent: true,
        gcjLng: 116.4,
        gcjLat: 39.9,
      },
    ];
    document.body.appendChild(el);
    await el.updateComplete;

    expect(el.shadowRoot!.querySelector(".t")?.textContent).toContain("驻留记录");
    expect(el.shadowRoot!.querySelector(".c")).toBeNull();
    const listEl = el.shadowRoot!.querySelector(".al") as HTMLElement | null;
    expect(listEl).not.toBeNull();
    expect(["", "none"]).toContain(getComputedStyle(listEl!).maxHeight);

    // Stationary person with 1 point hides playback controls and explains why playback is off.
    el.entityId = "person.alice";
    el.isZone = false;
    el.roadSnapAvailable = true;
    el.points = makePoints(1, 1_700_000_000_000, 60_000);
    el.zoneActivity = [
      {
        key: "zone:zone.home:1",
        zoneId: "zone.home",
        label: "家",
        zoneColor: "#03a9f4",
        startMs: 1_700_000_000_000,
        endMs: 1_700_003_600_000,
        durationMs: 3_600_000,
        isCurrent: true,
        gcjLng: 116.391275,
        gcjLat: 39.906217,
      },
    ];
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector(".t")?.textContent).toContain("历史轨迹");
    expect(el.shadowRoot!.querySelector(".h")).not.toBeNull();
    expect(el.shadowRoot!.querySelector(".c")).toBeNull();
    expect(el.shadowRoot!.querySelector("[data-speed-bar]")).toBeNull();
    expect(el.shadowRoot!.querySelector('[data-action="timeline-follow"]')).toBeNull();
    expect(el.shadowRoot!.querySelector("[data-timeline-legend]")).toBeNull();
    const stationaryText = el.shadowRoot!.querySelector('[data-timeline-status="stationary"]')?.textContent ?? "";
    expect(stationaryText).toContain("一直在");
    expect(stationaryText).toContain("位置未移动");
    expect(el.shadowRoot!.querySelector(".al")).not.toBeNull();

    const focusedEvents: TimelineFocusPointDetail[] = [];
    const sampleEvents: TimelineSampleDetail[] = [];
    el.addEventListener("timeline-focus-point", (e) => {
      focusedEvents.push((e as CustomEvent<TimelineFocusPointDetail>).detail);
    });
    el.addEventListener("timeline-sample", (e) => {
      sampleEvents.push((e as CustomEvent<TimelineSampleDetail>).detail);
    });
    (el.shadowRoot!.querySelector(".act-row") as HTMLButtonElement).click();
    await el.updateComplete;
    expect(focusedEvents).toHaveLength(1);
    expect(sampleEvents).toHaveLength(0);
  });

  it("renders stacked left-aligned confidence rows without a right-pushed .cfr element", async () => {
    const el = document.createElement("amap-timeline") as AmapTimeline;
    el.entityId = "person.alice";
    el.hoursToShow = 24;
    el.points = makePoints(4);
    el.roadSnapAvailable = true;
    el.reportedPointCount = 12;
    el.legCount = 2;
    el.trackConfidence = {
      overallPct: 78,
      verifiedPct: 60,
      simulatedPct: 40,
      historyAssisted: true,
    };
    document.body.appendChild(el);
    await el.updateComplete;

    expect(el.shadowRoot!.querySelector('[data-action="timeline-road-snap"]')).toBeNull();
    const cf = el.shadowRoot!.querySelector('[data-timeline-confidence="simulated"]') as HTMLElement | null;
    expect(cf).not.toBeNull();
    expect(getComputedStyle(cf!).flexDirection).toBe("column");
    expect(cf!.querySelector(".cfr")).toBeNull();
    expect(cf!.querySelector(".cfb")).not.toBeNull();
    expect((cf!.querySelector(".cfb-v") as HTMLElement | null)?.style.width).toBe("60%");
    expect((cf!.querySelector(".cfb-s") as HTMLElement | null)?.style.width).toBe("40%");

    const cfh = cf!.querySelector(".cfh");
    expect(cfh?.textContent).toContain("高德导航拟合");
    expect(cfh?.textContent).toContain("历史走廊校准");
    expect(cfh?.textContent).toContain("置信度 78%");

    const cfl = cf!.querySelector(".cfl");
    expect(cfl?.querySelector(".sw.g")).not.toBeNull();
    expect(cfl?.querySelector(".sw.s")).not.toBeNull();
    expect(cfl?.querySelector(".sw.r")).not.toBeNull();
    expect(cfl?.querySelector(".sw.p")).not.toBeNull();
    expect(cfl?.querySelector(".sw.m")).not.toBeNull();
    expect(cfl?.textContent).toContain("时间 早→晚");
    expect(cfl?.textContent).toContain("实测 60%");
    expect(cfl?.textContent).toContain("导航模拟 40%");
    expect(cfl?.textContent).toContain("上报点 12");
    expect(cfl?.textContent).toContain("较早行程");

    const cfn = cf!.querySelector(".cfn");
    expect(cfn?.textContent).toContain("柔光双层带为路网推演");
    expect(cfn?.textContent).toContain("模拟段非真实轨迹");

    el.trackConfidence = {
      overallPct: 0,
      verifiedPct: 0,
      simulatedPct: 0,
      historyAssisted: false,
      fallbackReason: "今日浏览器贴路次数已达上限",
    };
    await el.updateComplete;
    const fb = el.shadowRoot!.querySelector('[data-timeline-confidence="fallback"]') as HTMLElement | null;
    expect(fb).not.toBeNull();
    expect(fb!.querySelector(".cfr")).toBeNull();
    expect(fb!.querySelector(".cfh .cftt")?.textContent).toContain("今日浏览器贴路次数已达上限");
    expect(fb!.querySelector(".cfh .cfn")?.textContent).toContain("当前回退为平滑曲线");
    expect(fb!.querySelector(".cfl .sw.g")).not.toBeNull();
    expect(fb!.querySelector(".cfb")).toBeNull();
    expect(fb!.querySelector(".cfl")?.textContent).toContain("时间 早→晚");

    el.roadSnapAvailable = false;
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector("[data-timeline-confidence]")).toBeNull();
    const rawLegend = el.shadowRoot!.querySelector('[data-timeline-legend="raw"]');
    expect(rawLegend).not.toBeNull();
    expect(rawLegend?.querySelector(".sw.g")).not.toBeNull();
    expect(rawLegend?.querySelector(".sw.p")).not.toBeNull();
    expect(rawLegend?.querySelector(".sw.m")).not.toBeNull();
    expect(rawLegend?.textContent).toContain("时间 早→晚");
    expect(rawLegend?.textContent).toContain("较早行程");
  });

  it("keeps playback active and preserves timestamp progress across same-window point swaps", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const cancelSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);
    const stepRaf = (ts: number) => {
      const entries = Array.from(rafCallbacks.entries());
      rafCallbacks.clear();
      for (const [, cb] of entries) {
        cb(ts);
      }
    };

    const t0 = 1_700_000_000_000;
    const spanMs = 9 * 60_000;
    const raw = makePoints(10, t0, 60_000);
    const snapped: HistoryTrackPoint[] = Array.from({ length: 40 }, (_, i) => {
      const ratio = i / 39;
      return {
        timestampMs: t0 + ratio * spanMs,
        rawLng: 116.39 + ratio * 0.009,
        rawLat: 39.9 + ratio * 0.009,
        gcjLng: 116.396 + ratio * 0.009,
        gcjLat: 39.905 + ratio * 0.009,
        wgsLng: 116.39 + ratio * 0.009,
        wgsLat: 39.9 + ratio * 0.009,
        state: i === 0 ? "home" : "not_home",
        zoneId: i === 0 ? "zone.home" : null,
        zoneLabel: i === 0 ? "家" : null,
      };
    });

    const el = document.createElement("amap-timeline") as AmapTimeline;
    el.entityId = "person.alice";
    el.hoursToShow = 24;
    el.points = raw;
    el.roadSnapAvailable = true;
    el.roadSnapLoading = true;
    document.body.appendChild(el);
    await el.updateComplete;

    const statusBefore = el.shadowRoot!.querySelector('[data-timeline-status="ready"]');
    expect(statusBefore?.textContent).toContain("正在拟合路线…");

    const slider = el.shadowRoot!.querySelector('[data-control="timeline-slider"]') as HTMLInputElement;
    const playBtn = el.shadowRoot!.querySelector('[data-action="timeline-play"]') as HTMLButtonElement;
    const speedBtn = el.shadowRoot!.querySelector('[data-action="timeline-speed"]') as HTMLButtonElement;

    const samples: TimelineSampleDetail[] = [];
    const playStates: TimelinePlayStateDetail[] = [];
    el.addEventListener("timeline-sample", (e) => {
      samples.push((e as CustomEvent<TimelineSampleDetail>).detail);
    });
    el.addEventListener("timeline-play-state", (e) => {
      playStates.push((e as CustomEvent<TimelinePlayStateDetail>).detail);
    });

    // Advance playback at 4x speed (slider value 800) to ~47% progress.
    const speedSlider = el.shadowRoot!.querySelector('[data-control="timeline-speed-slider"]') as HTMLInputElement;
    speedSlider.value = "800";
    speedSlider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    expect(speedBtn.textContent?.trim()).toBe("4×");
    playBtn.click();
    await el.updateComplete;
    let now = 1000;
    stepRaf(now);
    for (let i = 0; i < 14; i += 1) {
      now += 100;
      stepRaf(now);
    }
    await el.updateComplete;
    const beforeSample = samples.at(-1)!.sample!;
    const beforeProgress = Number(slider.value) / 1000;
    expect(beforeProgress).toBeGreaterThan(0.4);
    expect(beforeProgress).toBeLessThan(0.55);

    cancelSpy.mockClear();
    samples.length = 0;
    playStates.length = 0;

    // Hot-swap to the 40-point snapped track with the same time window.
    el.points = snapped;
    el.roadSnapLoading = false;
    await el.updateComplete;

    expect(cancelSpy).not.toHaveBeenCalled();
    expect(playStates.some((s) => !s.playing)).toBe(false);
    expect(rafCallbacks.size).toBe(1);
    const expectedProgress = progressForTimestamp(snapped, beforeSample.timestampMs, buildPlaybackSchedule(snapped));
    expect(Math.abs(Number(slider.value) / 1000 - expectedProgress)).toBeLessThan(0.002);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.trackSwapped).toBe(true);
    expect(Math.abs((samples[0]!.sample?.timestampMs ?? 0) - beforeSample.timestampMs)).toBeLessThan(50);
    expect((samples[0]!.sample?.gcjLat ?? 0) - beforeSample.gcjLat).toBeCloseTo(0.004, 3);
    expect(el.shadowRoot!.querySelector('[data-timeline-status="ready"]')?.textContent).not.toContain("正在拟合路线…");

    // Continue rAF frames to verify playback advances to completion.
    for (let i = 0; i < 30 && rafCallbacks.size > 0; i += 1) {
      now += 100;
      stepRaf(now);
    }
    await el.updateComplete;
    expect(rafCallbacks.size).toBe(0);
    expect(slider.value).toBe("1000");
    expect(playStates.at(-1)?.playing).toBe(false);

    // Paused scrub at ~60% preserves timestamp progress and emits trackSwapped: true.
    slider.value = "600";
    slider.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await el.updateComplete;
    const scrubSample = samples.at(-1)!.sample!;
    samples.length = 0;
    el.points = raw;
    await el.updateComplete;
    const expectedRawProgress = progressForTimestamp(raw, scrubSample.timestampMs, buildPlaybackSchedule(raw));
    expect(Math.abs(Number(slider.value) / 1000 - expectedRawProgress)).toBeLessThan(0.002);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.trackSwapped).toBe(true);
    expect(scrubSample.gcjLat - (samples[0]!.sample?.gcjLat ?? 0)).toBeCloseTo(0.004, 3);

    // Switching entityId still hard-resets playback and slider to 0.
    playBtn.click();
    await el.updateComplete;
    stepRaf(now + 100);
    stepRaf(now + 200);
    await el.updateComplete;
    expect(Number(slider.value)).toBeGreaterThan(0);
    cancelSpy.mockClear();
    playStates.length = 0;
    el.entityId = "person.bob";
    await el.updateComplete;
    expect(cancelSpy).toHaveBeenCalled();
    expect(playStates.some((s) => !s.playing)).toBe(true);
    expect(slider.value).toBe("0");

    // Loading a disjoint time window also hard-resets playback and slider to 0.
    playBtn.click();
    await el.updateComplete;
    stepRaf(now + 300);
    stepRaf(now + 400);
    await el.updateComplete;
    expect(Number(slider.value)).toBeGreaterThan(0);
    cancelSpy.mockClear();
    playStates.length = 0;
    el.points = makePoints(10, t0 + 10 * 3_600_000, 60_000);
    await el.updateComplete;
    expect(cancelSpy).toHaveBeenCalled();
    expect(playStates.some((s) => !s.playing)).toBe(true);
    expect(slider.value).toBe("0");

    // Status suffix disappears when roadSnapAvailable is false even while roadSnapLoading is true.
    el.roadSnapAvailable = false;
    el.roadSnapLoading = true;
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector('[data-timeline-status="ready"]')?.textContent).not.toContain("正在拟合路线…");
  });

  it("paces dense <20m moving vertices uniformly while compressing >=60s stationary stays", () => {
    const startMs = 1_700_000_000_000;
    const stepLng = 8 / (111_320 * Math.cos((39.9 * Math.PI) / 180));
    const pts: HistoryTrackPoint[] = [];
    // 10 moving steps of ~8 m / 800 ms (~10 m/s) followed by a 120 s dwell.
    for (let i = 0; i <= 10; i += 1) {
      pts.push({
        timestampMs: startMs + i * 800,
        rawLng: 116.4 + i * stepLng,
        rawLat: 39.9,
        gcjLng: 116.4 + i * stepLng,
        gcjLat: 39.9,
        wgsLng: 116.4 + i * stepLng,
        wgsLat: 39.9,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      });
    }
    const dwellEnd = pts[pts.length - 1]!;
    pts.push({ ...dwellEnd, timestampMs: dwellEnd.timestampMs + 120_000 });

    const sched = buildPlaybackSchedule(pts);
    const movingWeights = sched.cumProgress.slice(1, 11).map((p, idx) => p - sched.cumProgress[idx]!);
    const dwellWeight = sched.cumProgress[11]! - sched.cumProgress[10]!;
    const avgMoving = movingWeights.reduce((a, b) => a + b, 0) / movingWeights.length;
    for (const w of movingWeights) {
      expect(Math.abs(w - avgMoving)).toBeLessThan(1e-4);
    }
    expect(sched.totalDistanceMeters).toBeCloseTo(80, 0);
    expect(dwellWeight).toBeLessThanOrEqual(0.04);
  });

  it("skips redundant polyline setOptions calls when segment styles are unchanged", () => {
    const setOptions = vi.fn();
    class StubPolyline {
      constructor(public opts: Record<string, unknown>) {}
      setOptions = setOptions;
    }
    const amap = { Polyline: StubPolyline } as unknown as AMapNamespace;
    const map = { add: vi.fn(), remove: vi.fn() } as unknown as AMapMap;
    const layer = new AmapTrackLayer();
    const baseSegs = buildGradientSegments(makePoints(4));

    layer.setTrack(amap, map, baseSegs);
    expect(setOptions).not.toHaveBeenCalled();

    layer.updateSegmentStyles(baseSegs.map((s) => ({ ...s })));
    expect(setOptions).not.toHaveBeenCalled();

    const changed = baseSegs.map((s, i) => (i === 0 ? { ...s, strokeOpacity: 0.32 } : { ...s }));
    layer.updateSegmentStyles(changed);
    expect(setOptions).toHaveBeenCalledTimes(1);
    expect(setOptions).toHaveBeenCalledWith(expect.objectContaining({ strokeOpacity: 0.32 }));

    layer.updateSegmentStyles(changed.map((s) => ({ ...s })));
    expect(setOptions).toHaveBeenCalledTimes(1);
  });

  it("draws a sub-pixel canvas playback puck, keeps DOM dot transparent while CustomLayer is active, and redraws on position-only changes", async () => {
    const arcCalls: Array<[number, number, number]> = [];
    const mockCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      arc: vi.fn((x: number, y: number, r: number) => {
        arcCalls.push([x, y, r]);
      }),
      drawImage: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      globalAlpha: 1,
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
    };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => mockCtx as unknown as CanvasRenderingContext2D) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      class MockPolyline {
        constructor(public opts: Record<string, unknown>) {}
      }
      class MockCustomLayer {
        setMap = vi.fn();
        render?: () => void;
        constructor(public canvas: HTMLCanvasElement, public opts: Record<string, unknown>) {}
      }
      class MockMarker {
        setPosition = vi.fn();
        constructor(public opts: Record<string, unknown>) {}
      }
      const mockMap = {
        add: vi.fn(),
        remove: vi.fn(),
        getZoom: () => 16,
        getCenter: () => ({ getLng: () => 116.4, getLat: () => 39.9 }),
        getSize: () => ({ width: 800, height: 600, getWidth: () => 800, getHeight: () => 600 }),
        lngLatToPixel: (ll: [number, number] | { getLng: () => number; getLat: () => number }) => {
          const [lng, lat] = Array.isArray(ll) ? ll : [ll.getLng(), ll.getLat()];
          return {
            x: Math.round(lng * 1e5),
            y: Math.round(-lat * 1e5),
          };
        },
      } as unknown as AMapMap;
      const mockAmap = {
        Polyline: MockPolyline,
        CustomLayer: MockCustomLayer,
        Marker: MockMarker,
      } as unknown as AMapNamespace;

      const pts = makePoints(4, 1_700_000_000_000, 60_000);
      const legs: HistoryTripLeg[] = [
        { index: 0, startMs: pts[0]!.timestampMs, endMs: pts[3]!.timestampMs, distanceMeters: 500, points: pts },
      ];
      const layer = new AmapTrackLayer();
      layer.setTrack(mockAmap, mockMap, buildLegTrackSegments(legs), undefined, true, undefined, { legs, isDark: true });

      const baseLng = pts[1]!.gcjLng;
      const baseLat = pts[1]!.gcjLat;
      layer.setPlaybackSample(mockAmap, mockMap, {
        timestampMs: pts[1]!.timestampMs,
        gcjLng: baseLng,
        gcjLat: baseLat,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      }, { isDark: true });
      await Promise.resolve();

      const addCalls = (mockMap.add as ReturnType<typeof vi.fn>).mock.calls;
      const markerArg = addCalls.flat().find((x: { opts?: { extData?: string } }) => x?.opts?.extData === "track:playback");
      const dotEl = markerArg.opts.content as HTMLElement;
      expect(dotEl.style.background).toBe("transparent");
      expect(dotEl.style.borderColor).toBe("transparent");
      expect(dotEl.style.boxShadow).toBe("none");
      expect(dotEl.style.width).toBe("16px");
      expect(dotEl.style.height).toBe("16px");
      expect(arcCalls.map((c) => c[2])).toEqual([11, 8, 5]);
      const firstX = arcCalls[2]![0];

      // Position-only change (same timestampMs) still schedules canvas redraw with fractional sub-1e-6 interpolation.
      arcCalls.length = 0;
      layer.setPlaybackSample(mockAmap, mockMap, {
        timestampMs: pts[1]!.timestampMs,
        gcjLng: baseLng + 0.0000004,
        gcjLat: baseLat,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      }, { isDark: true });
      await Promise.resolve();
      expect(arcCalls.map((c) => c[2])).toEqual([11, 8, 5]);
      expect(arcCalls[2]![0]).not.toBe(firstX);

      // Switching to polyline fallback restores visible DOM dot styling.
      layer.setTrack({ Polyline: MockPolyline } as unknown as AMapNamespace, mockMap, buildLegTrackSegments(legs), undefined, true);
      expect(dotEl.style.background).toBe("#03a9f4");
      expect(dotEl.style.borderColor).toBe("#f8fafc");
      expect(dotEl.style.boxShadow).toContain("rgba(3,169,244,.28)");
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });

  it("uses <= 16 lngLatToContainer calls on a 500-point track and keeps chevrons world-pinned at sub-pixel accuracy", () => {
    const chevTips: Array<[number, number]> = [];
    let pendingTip: [number, number] | null = null;
    let currentLineWidth = 1;
    const mockCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(() => {
        pendingTip = null;
      }),
      moveTo: vi.fn(),
      lineTo: vi.fn((x: number, y: number) => {
        if (Math.abs(currentLineWidth - 1.65) < 0.01 && pendingTip === null) {
          pendingTip = [x, y];
        }
      }),
      stroke: vi.fn(() => {
        if (pendingTip) {
          chevTips.push(pendingTip);
          pendingTip = null;
        }
      }),
      fill: vi.fn(),
      arc: vi.fn(),
      drawImage: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillStyle: "",
      strokeStyle: "",
      get lineWidth() {
        return currentLineWidth;
      },
      set lineWidth(v: number) {
        currentLineWidth = v;
      },
      lineCap: "round",
      lineJoin: "round",
      globalAlpha: 1,
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
    };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => mockCtx as unknown as CanvasRenderingContext2D) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const mercYDeg = (lat: number) => (180 / Math.PI) * Math.log(Math.tan(Math.PI * 0.25 + (lat * Math.PI) / 360));
      let cLng = 116.408;
      let cLat = 39.9;
      let zoom = 15;
      const exactProj = (lng: number, lat: number): [number, number] => {
        const pxPerDeg = (256 * Math.pow(2, zoom)) / 360;
        return [
          400 + (lng - cLng) * pxPerDeg,
          300 - (mercYDeg(lat) - mercYDeg(cLat)) * pxPerDeg,
        ];
      };
      const projSpy = vi.fn((ll: [number, number] | { getLng: () => number; getLat: () => number }) => {
        const [rawLng, rawLat] = Array.isArray(ll) ? ll : [ll.getLng(), ll.getLat()];
        // Simulate AMap 1e-6 deg input quantization and integer pixel rounding.
        const qLng = Math.round(rawLng * 1e6) / 1e6;
        const qLat = Math.round(rawLat * 1e6) / 1e6;
        const [x, y] = exactProj(qLng, qLat);
        return { x: Math.round(x), y: Math.round(y), getX: () => Math.round(x), getY: () => Math.round(y) };
      });
      class MockPolyline {
        constructor(public opts: Record<string, unknown>) {}
      }
      let renderFn: (() => void) | undefined;
      class MockCustomLayer {
        setMap = vi.fn();
        set render(fn: (() => void) | undefined) {
          renderFn = fn;
        }
        get render() {
          return renderFn;
        }
        constructor(public canvas: HTMLCanvasElement, public opts: Record<string, unknown>) {}
      }
      const mockMap = {
        add: vi.fn(),
        remove: vi.fn(),
        getZoom: () => zoom,
        getCenter: () => ({ getLng: () => cLng, getLat: () => cLat }),
        getSize: () => ({ width: 800, height: 600, getWidth: () => 800, getHeight: () => 600 }),
        lngLatToContainer: projSpy,
      } as unknown as AMapMap;
      const mockAmap = {
        Polyline: MockPolyline,
        CustomLayer: MockCustomLayer,
      } as unknown as AMapNamespace;

      const t0 = 1_700_000_000_000;
      const pts: HistoryTrackPoint[] = Array.from({ length: 500 }, (_, i) => ({
        timestampMs: t0 + i * 2000,
        rawLng: 116.4 + i * 0.00004,
        rawLat: 39.9,
        wgsLng: 116.4 + i * 0.00004,
        wgsLat: 39.9,
        gcjLng: 116.4 + i * 0.00004,
        gcjLat: 39.9,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      }));
      const legs: HistoryTripLeg[] = [
        { index: 0, startMs: pts[0]!.timestampMs, endMs: pts.at(-1)!.timestampMs, distanceMeters: 1700, points: pts },
      ];

      const layer = new AmapTrackLayer();
      layer.setTrack(mockAmap, mockMap, buildLegTrackSegments(legs), undefined, true, undefined, { legs, isDark: true });
      expect(projSpy.mock.calls.length).toBeLessThanOrEqual(16);
      expect(chevTips.length).toBeGreaterThan(2);

      const invMercYDeg = (my: number) => (180 / Math.PI) * (2 * Math.atan(Math.exp((my * Math.PI) / 180)) - Math.PI * 0.5);
      const toWorld = (sx: number, sy: number): [number, number] => {
        const pxPerDeg = (256 * Math.pow(2, zoom)) / 360;
        return [cLng + (sx - 400) / pxPerDeg, invMercYDeg(mercYDeg(cLat) - (sy - 300) / pxPerDeg)];
      };
      const worldFrame1 = chevTips.map(([x, y]) => toWorld(x, y));

      // Fractional pan across integer pixel phases keeps every chevron pinned within 0.75 px.
      projSpy.mockClear();
      chevTips.length = 0;
      cLng = 116.40837;
      cLat = 39.90013;
      renderFn?.();
      expect(projSpy.mock.calls.length).toBeLessThanOrEqual(16);
      const expectedFrame2 = worldFrame1.map(([lng, lat]) => exactProj(lng, lat));
      expect(chevTips.length).toBeGreaterThan(2);
      let matched = 0;
      for (const [fx, fy] of expectedFrame2) {
        if (fx < 0 || fx > 800 || fy < 0 || fy > 600) continue;
        const bestDist = Math.min(...chevTips.map(([cx, cy]) => Math.hypot(cx - fx, cy - fy)));
        expect(bestDist).toBeLessThan(0.75);
        matched += 1;
      }
      expect(matched).toBeGreaterThan(2);

      // Fractional zoom within the same octave keeps world coordinates pinned within 0.75 px.
      projSpy.mockClear();
      chevTips.length = 0;
      zoom = 15.35;
      renderFn?.();
      expect(projSpy.mock.calls.length).toBeLessThanOrEqual(16);
      const expectedFrame3 = worldFrame1.map(([lng, lat]) => exactProj(lng, lat));
      let matchedZoom = 0;
      for (const [fx, fy] of expectedFrame3) {
        if (fx < 0 || fx > 800 || fy < 0 || fy > 600) continue;
        const bestDist = Math.min(...chevTips.map(([cx, cy]) => Math.hypot(cx - fx, cy - fy)));
        expect(bestDist).toBeLessThan(0.75);
        matchedZoom += 1;
      }
      expect(matchedZoom).toBeGreaterThan(2);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });

  it("restores a mid-drive origin from prior entity entries and skips zone or dwell starts", async () => {
    const { hass, snapshot } = createTestEntities();
    const alice = snapshot.allById.get("person.alice")!;
    const nowMs = Date.parse("2026-12-22T12:00:00Z");
    const windowStartMs = nowMs - 48 * 3_600_000;
    const tFirst = windowStartMs + 60_000;
    const baseEntries = [
      { s: "not_home", a: { latitude: 39.91, longitude: 116.395 }, lu: tFirst / 1000 },
      { s: "not_home", a: { latitude: 39.92, longitude: 116.405 }, lu: (tFirst + 120_000) / 1000 },
      { s: "not_home", a: { latitude: 39.93, longitude: 116.415 }, lu: (tFirst + 240_000) / 1000 },
    ];
    const callWS = vi.fn(async () => ({ "person.alice": baseEntries }));
    const base = await fetchEntityHistory({
      hass: { ...hass, callWS: callWS as unknown as HomeAssistant["callWS"] },
      entity: alice,
      zones: snapshot.zones,
      hoursToShow: 48,
      nowMs,
    });
    expect(callWS).toHaveBeenCalledWith(expect.objectContaining({
      start_time: new Date(windowStartMs).toISOString(),
    }));

    const priorEntityEntries = normalizeHistoryEntries([
      { s: "home", a: { latitude: 39.906217, longitude: 116.391275 }, lu: (tFirst - 25 * 60_000) / 1000 },
      { s: "home", a: { latitude: 39.906217, longitude: 116.391275 }, lu: (tFirst - 12 * 60_000) / 1000 },
      { s: "home", a: { latitude: 39.906217, longitude: 116.391275 }, lu: (tFirst - 4 * 60_000) / 1000 },
    ]);
    const extended = extendInProgressOrigin({
      base,
      priorEntityEntries,
      entity: alice,
      zones: snapshot.zones,
      isDark: true,
    });
    expect(extended).not.toBeNull();
    expect(extended!.legs[0]!.points[0]!.zoneId).toBe("zone.home");
    expect(extended!.zoneActivity.some((a) => a.zoneId === "zone.home")).toBe(true);

    // Returns null when the base window already starts in a zone.
    const inZonePts = base.points.map((p, i) => (i === 0 ? { ...p, zoneId: "zone.home", zoneLabel: "家", state: "home" } : p));
    expect(extendInProgressOrigin({
      base: { ...base, points: inZonePts },
      priorEntityEntries,
      entity: alice,
      zones: snapshot.zones,
    })).toBeNull();

    // Returns null when the base window starts with a stationary dwell >= 5 min.
    const dwellStart = [
      { ...base.points[0]!, timestampMs: tFirst },
      { ...base.points[0]!, timestampMs: tFirst + 6 * 60_000 },
      { ...base.points[2]!, timestampMs: tFirst + 10 * 60_000 },
    ];
    expect(extendInProgressOrigin({
      base: { ...base, points: dwellStart },
      priorEntityEntries,
      entity: alice,
      zones: snapshot.zones,
    })).toBeNull();
  });

  it("draws endpoint badges, merges coincident endpoints, and nudges away from idle zone centers", async () => {
    const texts: Array<{ text: string; x: number; y: number }> = [];
    const mockCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      arc: vi.fn(),
      fillText: vi.fn((text: string, x: number, y: number) => {
        texts.push({ text, x, y });
      }),
      drawImage: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      globalAlpha: 1,
      font: "",
      textAlign: "center",
      textBaseline: "middle",
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
    };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => mockCtx as unknown as CanvasRenderingContext2D) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      class MockPolyline {
        constructor(public opts: Record<string, unknown>) {}
      }
      class MockCustomLayer {
        setMap = vi.fn();
        setzIndex = vi.fn();
        render?: () => void;
        constructor(public canvas: HTMLCanvasElement, public opts: Record<string, unknown>) {}
      }
      const baseLng = 116.4;
      const baseLat = 39.9;
      const mockMap = {
        add: vi.fn(),
        remove: vi.fn(),
        getZoom: () => 14,
        getCenter: () => ({ getLng: () => baseLng, getLat: () => baseLat }),
        getSize: () => ({ width: 800, height: 600, getWidth: () => 800, getHeight: () => 600 }),
        lngLatToContainer: ([lng, lat]: [number, number]) => ({
          x: 400 + (lng - baseLng) * 10_000,
          y: 300 - (lat - baseLat) * 10_000,
        }),
      } as unknown as AMapMap;
      const mockAmap = { Polyline: MockPolyline, CustomLayer: MockCustomLayer } as unknown as AMapNamespace;

      const t0 = 1_700_000_000_000;
      const openPts: HistoryTrackPoint[] = [
        { timestampMs: t0, rawLng: baseLng, rawLat: baseLat, wgsLng: baseLng, wgsLat: baseLat, gcjLng: baseLng, gcjLat: baseLat, state: "home", zoneId: "zone.home", zoneLabel: "家" },
        { timestampMs: t0 + 120_000, rawLng: baseLng + 0.01, rawLat: baseLat, wgsLng: baseLng + 0.01, wgsLat: baseLat, gcjLng: baseLng + 0.01, gcjLat: baseLat, state: "not_home", zoneId: null, zoneLabel: null },
      ];
      const openLegs: HistoryTripLeg[] = [
        { index: 0, startMs: t0, endMs: t0 + 120_000, distanceMeters: 850, points: openPts },
      ];
      const layer = new AmapTrackLayer();
      layer.setTrack(mockAmap, mockMap, buildLegTrackSegments(openLegs), undefined, true, undefined, { legs: openLegs, isDark: true });
      expect(texts.map((t) => t.text)).toEqual(["起", "终"]);
      const unnudgedStart = texts[0]!;

      // Coincident zone center nudges the idle start badge outward by ~22 px.
      texts.length = 0;
      layer.syncZoneClearance(mockMap, [[baseLng, baseLat]]);
      await Promise.resolve();
      const nudgedStart = texts.find((t) => t.text === "起")!;
      expect(Math.hypot(nudgedStart.x - unnudgedStart.x, nudgedStart.y - unnudgedStart.y)).toBeGreaterThan(20);

      // During playback, zone clearance offsets turn off.
      texts.length = 0;
      layer.setPlaybackActive(true);
      await Promise.resolve();
      const playingStart = texts.find((t) => t.text === "起")!;
      expect(Math.hypot(playingStart.x - unnudgedStart.x, playingStart.y - unnudgedStart.y)).toBeLessThan(1);

      // Coincident start and end endpoints collapse into one "起·终" pill.
      texts.length = 0;
      const loopPts: HistoryTrackPoint[] = [
        openPts[0]!,
        openPts[1]!,
        { ...openPts[0]!, timestampMs: t0 + 240_000 },
      ];
      const loopLegs: HistoryTripLeg[] = [
        { index: 0, startMs: t0, endMs: t0 + 240_000, distanceMeters: 1700, points: loopPts },
      ];
      layer.setPlaybackActive(false);
      layer.setTrack(mockAmap, mockMap, buildLegTrackSegments(loopLegs), undefined, true, undefined, { legs: loopLegs, isDark: true });
      expect(texts.map((t) => t.text)).toEqual(["起·终"]);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });

  it("drops 48h indoor home jitter and single Wi-Fi bounce into zero legs and one settled point", async () => {
    const { hass, snapshot } = createTestEntities();
    const alice = snapshot.allById.get("person.alice")!;
    const nowMs = Date.parse("2026-12-23T00:00:00Z");
    const t0 = nowMs - 48 * 3_600_000;
    const baseLat = 39.906217;
    const baseLng = 116.391275;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((baseLat * Math.PI) / 180);
    const entries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 59; i += 1) {
      const angle = i * 2.1;
      const radiusM = 6 + (i % 5) * 4.75; // 6 m to 25 m inside zone.home.
      let dx = Math.cos(angle) * radiusM;
      let dy = Math.sin(angle) * radiusM;
      let tsMs = t0 + i * 48 * 60_000;
      let acc = 12 + (i % 4) * 5;
      if (i === 29) {
        // Place one 120 m Wi-Fi bounce between i=28 and i=30 (< 180 s window).
        const prevTs = t0 + 28 * 48 * 60_000;
        tsMs = prevTs + 45_000;
        dx = 120;
        dy = 0;
        acc = 20;
      } else if (i === 30) {
        tsMs = t0 + 28 * 48 * 60_000 + 95_000;
        dx = Math.cos(28 * 2.1) * 8 + 4;
        dy = Math.sin(28 * 2.1) * 8 + 3;
        acc = 10;
      }
      entries.push({
        s: "home",
        a: {
          latitude: baseLat + dy / mLat,
          longitude: baseLng + dx / mLng,
          gps_accuracy: acc,
        },
        lu: tsMs / 1000,
      });
    }
    let rawCumDist = 0;
    for (let i = 1; i < entries.length; i += 1) {
      const a = entries[i - 1]!.a as { latitude: number; longitude: number };
      const b = entries[i]!.a as { latitude: number; longitude: number };
      rawCumDist += haversineDistanceMeters(a.longitude, a.latitude, b.longitude, b.latitude);
    }
    expect(rawCumDist).toBeGreaterThan(200);

    const callWS = vi.fn(async () => ({ "person.alice": entries }));
    const res = await fetchEntityHistory({
      hass: { ...hass, callWS: callWS as unknown as HomeAssistant["callWS"] },
      entity: alice,
      zones: snapshot.zones,
      hoursToShow: 48,
      nowMs,
    });
    expect(res.points).toHaveLength(58);
    expect(res.legs).toEqual([]);
    expect(res.segments).toEqual([]);
    const reassembled = reassembleTrackPoints(res.legs, res.points);
    expect(reassembled).toHaveLength(1);
    expect(reassembled[0]!.zoneId).toBe("zone.home");
    const [baseGcjLng, baseGcjLat] = wgs84ToGcj02(baseLng, baseLat);
    expect(haversineDistanceMeters(reassembled[0]!.gcjLng, reassembled[0]!.gcjLat, baseGcjLng, baseGcjLat)).toBeLessThan(35);
  });

  it("drops unzoned indoor brownian jitter with high cumulative path length and spread below 45 m", () => {
    const t0 = 1_700_000_000_000;
    const baseLat = 39.98412;
    const baseLng = 116.30749;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((baseLat * Math.PI) / 180);
    const pts: HistoryTrackPoint[] = [];
    for (let i = 0; i < 40; i += 1) {
      const r = i % 2 === 0 ? 18 : -18;
      const dx = r * Math.cos(i * 0.35);
      const dy = r * Math.sin(i * 0.35);
      pts.push({
        timestampMs: t0 + i * 30_000,
        rawLng: baseLng + dx / mLng,
        rawLat: baseLat + dy / mLat,
        gcjLng: baseLng + dx / mLng,
        gcjLat: baseLat + dy / mLat,
        wgsLng: baseLng + dx / mLng,
        wgsLat: baseLat + dy / mLat,
        gpsAccuracy: 15,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      });
    }
    let totalDist = 0;
    for (let i = 1; i < pts.length; i += 1) {
      totalDist += haversineDistanceMeters(pts[i - 1]!.gcjLng, pts[i - 1]!.gcjLat, pts[i]!.gcjLng, pts[i]!.gcjLat);
    }
    expect(totalDist).toBeGreaterThan(150);
    expect(maxTrackSpreadMeters(pts)).toBeLessThan(45);
    expect(splitTrackIntoLegs(pts)).toEqual([]);
  });

  it("rejects coarse indoor Wi-Fi clouds with high cumulative length", () => {
    const t0 = 1_700_000_000_000;
    const baseLat = 39.98412;
    const baseLng = 116.30749;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((baseLat * Math.PI) / 180);
    const pts: HistoryTrackPoint[] = Array.from({ length: 30 }, (_, i) => {
      const angle = i * 2.25;
      const r = 45 + (i % 5) * 6.25; // 90 m to 140 m across opposite sides.
      const dx = Math.cos(angle) * r;
      const dy = Math.sin(angle) * r;
      return {
        timestampMs: t0 + i * 60_000,
        rawLng: baseLng + dx / mLng,
        rawLat: baseLat + dy / mLat,
        gcjLng: baseLng + dx / mLng,
        gcjLat: baseLat + dy / mLat,
        wgsLng: baseLng + dx / mLng,
        wgsLat: baseLat + dy / mLat,
        gpsAccuracy: 75 + (i % 5) * 5,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      };
    });
    let grossM = 0;
    for (let i = 1; i < pts.length; i += 1) {
      grossM += haversineDistanceMeters(pts[i - 1]!.gcjLng, pts[i - 1]!.gcjLat, pts[i]!.gcjLng, pts[i]!.gcjLat);
    }
    expect(grossM).toBeGreaterThan(600);
    const sig = computeMoveSignificance(pts);
    expect(sig.spanMeters).toBeGreaterThanOrEqual(90);
    expect(sig.spanMeters).toBeLessThanOrEqual(145);
    expect(sig.significant).toBe(false);
    expect(splitTrackIntoLegs(pts)).toEqual([]);
  });

  it("ignores an uncorroborated 90 m excursion during a 48h stay and keeps a corroborated 300 m departure", () => {
    const t0 = 1_700_000_000_000;
    const baseLat = 39.906217;
    const baseLng = 116.391275;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((baseLat * Math.PI) / 180);
    const mk = (tsMs: number, x: number, y: number, acc = 10): HistoryTrackPoint => ({
      timestampMs: tsMs,
      rawLng: baseLng + x / mLng,
      rawLat: baseLat + y / mLat,
      gcjLng: baseLng + x / mLng,
      gcjLat: baseLat + y / mLat,
      wgsLng: baseLng + x / mLng,
      wgsLat: baseLat + y / mLat,
      gpsAccuracy: acc,
      state: "not_home",
      zoneId: null,
      zoneLabel: null,
    });
    const stay: HistoryTrackPoint[] = [];
    for (let i = 0; i < 48; i += 1) {
      stay.push(mk(t0 + i * 3_600_000, (i % 3) - 1, (i % 2) - 0.5, 10));
      if (i === 24) {
        stay.push(mk(t0 + i * 3_600_000 + 60_000, 90, 0, 10));
        stay.push(mk(t0 + i * 3_600_000 + 180_000, 1, 0, 10));
      }
    }
    expect(splitTrackIntoLegs(stay)).toEqual([]);

    const depEndTs = t0 + 48 * 3_600_000;
    const withExit = [
      ...stay,
      mk(depEndTs + 60_000, 300, 0, 10),
      mk(depEndTs + 120_000, 305, 2, 10),
    ];
    const legs = splitTrackIntoLegs(withExit);
    expect(legs).toHaveLength(1);
    const sig = computeMoveSignificance(legs[0]!.anchors ?? legs[0]!.points);
    expect(sig.significant).toBe(true);
    expect(sig.reducedChi2).toBeGreaterThanOrEqual(1.15);
  });

  it("rejects anti-correlated Brownian oscillation inside 250 m", () => {
    const t0 = 1_700_000_000_000;
    const baseLat = 39.98412;
    const baseLng = 116.30749;
    const mLat = 111_320;
    const mLng = mLat * Math.cos((baseLat * Math.PI) / 180);
    const pts: HistoryTrackPoint[] = Array.from({ length: 12 }, (_, i) => {
      const dx = i % 2 === 0 ? 0 : 75;
      const dy = (i % 3) * 0.5;
      return {
        timestampMs: t0 + i * 30_000,
        rawLng: baseLng + dx / mLng,
        rawLat: baseLat + dy / mLat,
        gcjLng: baseLng + dx / mLng,
        gcjLat: baseLat + dy / mLat,
        wgsLng: baseLng + dx / mLng,
        wgsLat: baseLat + dy / mLat,
        gpsAccuracy: 10,
        state: "not_home",
        zoneId: null,
        zoneLabel: null,
      };
    });
    const sig = computeMoveSignificance(pts);
    expect(sig.spanMeters).toBeLessThan(250);
    expect(sig.significant).toBe(false);
  });
});
