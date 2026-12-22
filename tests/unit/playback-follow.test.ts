// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AmapMapRenderer,
  computePlaybackCruiseZoom,
  type AmapRendererCallbacks,
} from "../../src/amap/map-renderer";
import { MapInitCircuitBreaker } from "../../src/amap/circuit-breaker";
import { AmapTrackLayer } from "../../src/amap/track-layer";
import type { ParsedEntitiesSnapshot, ParsedMapEntity } from "../../src/data/entities";
import type { HistoryTrackPoint, PlaybackSample } from "../../src/data/history";
import type { AMapLngLat, AMapLngLatLike, AMapNamespace, AMapPixel } from "../../src/types/amap";

const SCALE = 10_000;

function toTuple(input: AMapLngLatLike): [number, number] {
  return Array.isArray(input) ? input : [input.getLng(), input.getLat()];
}

function makeLngLat(lng: number, lat: number): AMapLngLat {
  return { lng, lat, getLng: () => lng, getLat: () => lat };
}

class StubPixel implements AMapPixel {
  constructor(
    public x: number,
    public y: number,
  ) {}
  getX(): number {
    return this.x;
  }
  getY(): number {
    return this.y;
  }
}

function installStubMap(opts: {
  zoom?: number;
  center?: [number, number];
  width?: number;
  height?: number;
  containerPixels?: boolean;
  withSetCenter?: boolean;
}) {
  let zoom = opts.zoom ?? 15;
  let center = opts.center ?? [116.4, 39.9];
  const width = opts.width ?? 1000;
  const height = opts.height ?? 800;
  const listeners = new Map<string, Set<(event?: unknown) => void>>();
  const zoomAndCenterCalls: Array<{
    zoom: number;
    center: [number, number];
    immediately?: boolean;
    duration?: number;
  }> = [];
  const setCenterCalls: Array<{
    center: [number, number];
    immediately?: boolean;
    duration?: number;
  }> = [];

  const toWorld = (lng: number, lat: number) => ({ x: lng * SCALE, y: -lat * SCALE });
  const fromWorld = (x: number, y: number): [number, number] => [x / SCALE, -y / SCALE];

  const lngLatToPixel = (lnglat: AMapLngLatLike): AMapPixel => {
    const [lng, lat] = toTuple(lnglat);
    const p = toWorld(lng, lat);
    if (!opts.containerPixels) {
      return new StubPixel(p.x, p.y);
    }
    const c = toWorld(center[0], center[1]);
    return new StubPixel(width / 2 + (p.x - c.x), height / 2 + (p.y - c.y));
  };

  const pixelToLngLat = (pixel: AMapPixel): AMapLngLat => {
    const x = pixel.getX ? pixel.getX() : pixel.x;
    const y = pixel.getY ? pixel.getY() : pixel.y;
    if (!opts.containerPixels) {
      const [lng, lat] = fromWorld(x, y);
      return makeLngLat(lng, lat);
    }
    const c = toWorld(center[0], center[1]);
    const [lng, lat] = fromWorld(c.x + (x - width / 2), c.y + (y - height / 2));
    return makeLngLat(lng, lat);
  };

  class StubMap {
    on(name: string, fn: (event?: unknown) => void) {
      let set = listeners.get(name);
      if (!set) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(fn);
    }
    off(name: string, fn?: (event?: unknown) => void) {
      if (!fn) {
        listeners.delete(name);
      } else {
        listeners.get(name)?.delete(fn);
      }
    }
    getZoom() {
      return zoom;
    }
    getCenter() {
      return makeLngLat(center[0], center[1]);
    }
    getSize() {
      return { width, height, getWidth: () => width, getHeight: () => height };
    }
    lngLatToPixel = lngLatToPixel;
    pixelToLngLat = pixelToLngLat;
    setZoomAndCenter(z: number, c: AMapLngLatLike, immediately?: boolean, duration?: number) {
      zoom = z;
      center = toTuple(c);
      zoomAndCenterCalls.push({ zoom: z, center, immediately, duration });
    }
    clearMap() {}
    destroy() {}
    remove() {}
  }
  if (opts.withSetCenter) {
    (StubMap.prototype as unknown as { setCenter: (c: AMapLngLatLike, immediately?: boolean, duration?: number) => void }).setCenter =
      function (c: AMapLngLatLike, immediately?: boolean, duration?: number) {
        center = toTuple(c);
        setCenterCalls.push({ center, immediately, duration });
      };
  }

  window.AMap = {
    Map: StubMap,
    Pixel: StubPixel,
    LngLat: class {
      constructor(public lng: number, public lat: number) {}
      getLng() { return this.lng; }
      getLat() { return this.lat; }
    },
    Marker: function StubMarker() {},
    Circle: function StubCircle() {},
    TileLayer: { Satellite: function Satellite() {}, RoadNet: function RoadNet() {}, Traffic: function Traffic() {} },
    plugin: (_p: string | string[], cb: () => void) => cb(),
  } as unknown as AMapNamespace;

  return {
    zoomAndCenterCalls,
    setCenterCalls,
    emit: (name: string) => {
      for (const fn of Array.from(listeners.get(name) ?? [])) {
        fn({});
      }
    },
    getListenerCount: (name: string) => listeners.get(name)?.size ?? 0,
  };
}

async function createInitializedRenderer(callbacks: AmapRendererCallbacks = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const renderer = new AmapMapRenderer(callbacks, new MapInitCircuitBreaker());
  const ok = await renderer.init({
    lightHost: host,
    amapKey: "test-key",
    mapStyle: "amap://styles/dark",
    viewMode: "2D",
    zoom: 15,
    center: [116.4, 39.9],
    clusterMarkers: false,
  });
  expect(ok).toBe(true);
  return { host, renderer };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  delete window.AMap;
});

describe("computePlaybackCruiseZoom", () => {
  it("maps bounding-box diagonal tiers to street-level zoom and pulls zoomed-in views out", () => {
    // ~15.5 km diagonal (>= 12 km -> 13.8)
    expect(computePlaybackCruiseZoom([[116.3, 39.9], [116.45, 39.98]], 15)).toBe(13.8);
    // ~6.5 km diagonal (>= 5 km -> 14.3)
    expect(computePlaybackCruiseZoom([[116.35, 39.9], [116.41, 39.935]], 15)).toBe(14.3);
    // ~3.0 km diagonal (>= 2 km -> 14.7)
    expect(computePlaybackCruiseZoom([[116.38, 39.9], [116.41, 39.915]], 15)).toBe(14.7);
    // ~0.9 km diagonal (< 2 km -> 15.0)
    expect(computePlaybackCruiseZoom([[116.4, 39.9], [116.408, 39.905]], 15)).toBe(15);
  });

  it("keeps moderate zoomed-out views and gently frames world-level views", () => {
    // Target is 15.0, floor is 14.2.
    expect(computePlaybackCruiseZoom([[116.4, 39.9], [116.405, 39.903]], 14.6)).toBe(14.6);
    expect(computePlaybackCruiseZoom([[116.4, 39.9], [116.405, 39.903]], 6)).toBe(14.2);
    expect(computePlaybackCruiseZoom([], 14)).toBe(14);
  });
});

describe("AmapMapRenderer playback follow", () => {
  it("keeps the camera still inside the 52% safe dead-box and pans with look-ahead on exit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const stub = installStubMap({ zoom: 15, center: [116.4, 39.9], width: 1000, height: 800 });
    const { renderer } = await createInitializedRenderer();
    const params = { layoutMode: "compact" as const };

    const cruiseZoom = renderer.startPlaybackFollow(
      [[116.4, 39.9], [116.405, 39.903]],
      [116.4, 39.9],
      params,
    );
    expect(cruiseZoom).toBe(15);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);
    expect(stub.zoomAndCenterCalls[0]?.duration).toBe(420);

    // Move point within 200 px of center (dead-box half-width is 260 px on 1000 px width).
    vi.advanceTimersByTime(500);
    expect(renderer.followPlaybackSample([116.42, 39.9], [116.44, 39.9], cruiseZoom, params)).toBe(false);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);

    // Exit dead-box (>260 px from center) after cooldown -> blends 65% point + 35% lookAhead.
    expect(renderer.followPlaybackSample([116.43, 39.9], [116.45, 39.91], cruiseZoom, params)).toBe(true);
    expect(stub.zoomAndCenterCalls).toHaveLength(2);
    expect(stub.zoomAndCenterCalls[1]?.center[0]).toBeCloseTo(116.43 * 0.65 + 116.45 * 0.35, 6);
    expect(stub.zoomAndCenterCalls[1]?.center[1]).toBeCloseTo(39.9 * 0.65 + 39.91 * 0.35, 6);
    expect(stub.zoomAndCenterCalls[1]?.duration).toBe(380);

    // Suppress pan inside the 360 ms cooldown even when outside the dead-box.
    vi.advanceTimersByTime(200);
    expect(renderer.followPlaybackSample([116.5, 39.9], null, cruiseZoom, params)).toBe(false);
    expect(stub.zoomAndCenterCalls).toHaveLength(2);

    // Allow pan when cooldown expires.
    vi.advanceTimersByTime(200);
    expect(renderer.followPlaybackSample([116.5, 39.9], null, cruiseZoom, params)).toBe(true);
    expect(stub.zoomAndCenterCalls).toHaveLength(3);
  });

  it("uses unoccluded viewport bounds identically for container-pixel projections", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const stub = installStubMap({
      zoom: 12,
      center: [116.4, 39.9],
      width: 1000,
      height: 800,
      containerPixels: true,
    });
    const { renderer } = await createInitializedRenderer();
    // Desktop sidebar covers left 400 px -> visible [400..1000], dead-box [544..856].
    const params = { layoutMode: "desktop" as const, sidebarWidth: 388, sidebarCollapsed: false };
    vi.advanceTimersByTime(500);
    // Center of full screen (x=500) falls outside left dead-box edge (544 px) -> triggers pan.
    expect(renderer.followPlaybackSample([116.4, 39.9], null, 12, params)).toBe(true);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);
    // Compensated center shifts west so [116.4, 39.9] sits in the visible area.
    expect(stub.zoomAndCenterCalls[0]!.center[0]).toBeLessThan(116.4);
  });

  it("preserves user zoom when preserveZoom is true and uses close-range follow parameters", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    const stub = installStubMap({ zoom: 16.8, center: [116.4, 39.9], width: 1000, height: 800 });
    const { renderer } = await createInitializedRenderer();
    const params = { layoutMode: "compact" as const };

    const cruiseZoom = renderer.startPlaybackFollow(
      [[116.4, 39.9], [116.45, 39.95]],
      [116.4, 39.9],
      params,
      true,
    );
    expect(cruiseZoom).toBe(16.8);
    expect(stub.zoomAndCenterCalls[0]?.zoom).toBe(16.8);

    // At zoom 16.8 (>= 15.2): margin 0.32 (dead-box half-width 180 px), cooldown 260 ms, blend 0.8/0.2, duration 300 ms.
    vi.advanceTimersByTime(300);
    expect(renderer.followPlaybackSample([116.42, 39.9], [116.44, 39.91], 14, params)).toBe(true);
    expect(stub.zoomAndCenterCalls[1]?.zoom).toBe(16.8);
    expect(stub.zoomAndCenterCalls[1]?.duration).toBe(300);
    expect(stub.zoomAndCenterCalls[1]?.center[0]).toBeCloseTo(116.42 * 0.8 + 116.44 * 0.2, 6);
    expect(stub.zoomAndCenterCalls[1]?.center[1]).toBeCloseTo(39.9 * 0.8 + 39.91 * 0.2, 6);

    // Cooldown suppresses pan at +200 ms, allows pan at +300 ms.
    vi.advanceTimersByTime(200);
    expect(renderer.followPlaybackSample([116.5, 39.9], null, 14, params)).toBe(false);
    vi.advanceTimersByTime(100);
    expect(renderer.followPlaybackSample([116.5, 39.9], null, 14, params)).toBe(true);
    expect(stub.zoomAndCenterCalls[2]?.zoom).toBe(16.8);
  });

  it("splits onUserPan and onUserZoom while firing onUserMapInteraction and removing listeners on destroy", async () => {
    const stub = installStubMap({});
    const onUserMapInteraction = vi.fn();
    const onUserPan = vi.fn();
    const onUserZoom = vi.fn();
    const { host, renderer } = await createInitializedRenderer({
      onUserMapInteraction,
      onUserPan,
      onUserZoom,
    });

    host.dispatchEvent(new Event("wheel"));
    expect(onUserZoom).toHaveBeenCalledTimes(1);
    expect(onUserPan).toHaveBeenCalledTimes(0);

    host.dispatchEvent(new Event("pointerdown"));
    host.dispatchEvent(new Event("touchstart"));
    const pinch = new Event("touchstart");
    Object.defineProperty(pinch, "touches", { value: [{}, {}] });
    host.dispatchEvent(pinch);
    expect(onUserZoom).toHaveBeenCalledTimes(2);
    expect(onUserPan).toHaveBeenCalledTimes(0);

    stub.emit("dragstart");
    expect(onUserPan).toHaveBeenCalledTimes(1);
    expect(onUserZoom).toHaveBeenCalledTimes(2);
    expect(onUserMapInteraction).toHaveBeenCalledTimes(5);
    expect(stub.getListenerCount("dragstart")).toBe(1);

    renderer.destroy();
    host.dispatchEvent(new Event("wheel"));
    host.dispatchEvent(new Event("pointerdown"));
    host.dispatchEvent(new Event("touchstart"));
    stub.emit("dragstart");
    expect(onUserMapInteraction).toHaveBeenCalledTimes(5);
    expect(onUserPan).toHaveBeenCalledTimes(1);
    expect(onUserZoom).toHaveBeenCalledTimes(2);
    expect(stub.getListenerCount("dragstart")).toBe(0);
  });

  it("glides smoothly toward target with exponential damping after the 430 ms framing window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const stub = installStubMap({ zoom: 15, center: [116.4, 39.9], width: 1000, height: 800 });
    const { renderer } = await createInitializedRenderer();
    const params = { layoutMode: "compact" as const, smooth: true };

    const cruiseZoom = renderer.startPlaybackFollow(
      [[116.4, 39.9], [116.41, 39.91]],
      [116.4, 39.9],
      params,
    );
    expect(stub.zoomAndCenterCalls).toHaveLength(1);

    // Skip updates during the initial 430 ms framing transition.
    vi.advanceTimersByTime(300);
    expect(renderer.followPlaybackSample([116.41, 39.9], [116.42, 39.9], cruiseZoom, params)).toBe(false);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);

    // After 430 ms, smooth follow glides monotonically closer each frame with duration 0.
    const targetLng = 116.41 * 0.75 + 116.42 * 0.25;
    let prevDist = Math.abs(targetLng - 116.4);
    vi.advanceTimersByTime(200);
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(16);
      expect(renderer.followPlaybackSample([116.41, 39.9], [116.42, 39.9], cruiseZoom, params)).toBe(true);
      const call = stub.zoomAndCenterCalls.at(-1)!;
      expect(call.immediately).toBe(true);
      expect(call.duration).toBe(0);
      const dist = Math.abs(targetLng - call.center[0]);
      expect(dist).toBeLessThan(prevDist);
      expect(dist).toBeGreaterThan(0);
      prevDist = dist;
    }
  });

  it("tracks zoomed-in (zoom 17.5) smooth ramps with zero look-ahead, frameDtMs, and setCenter without resetting zoom", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(60_000);
    const stub = installStubMap({
      zoom: 17.5,
      center: [116.4, 39.9],
      width: 1000,
      height: 800,
      withSetCenter: true,
    });
    const { renderer } = await createInitializedRenderer();
    const baseParams = { layoutMode: "compact" as const, smooth: true };

    const cruiseZoom = renderer.startPlaybackFollow(
      [[116.4, 39.9], [116.405, 39.902]],
      [116.4, 39.9],
      baseParams,
      true,
    );
    expect(cruiseZoom).toBe(17.5);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);

    // preserveZoom with distPx <= 24 enables immediate smooth tracking without the 430 ms hold.
    const step = 0.0002;
    const p1: [number, number] = [116.4 + step, 39.9];
    expect(
      renderer.followPlaybackSample(p1, [116.4 + 0.01, 39.9 + 0.01], cruiseZoom, { ...baseParams, frameDtMs: 16 }),
    ).toBe(true);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);
    expect(stub.setCenterCalls).toHaveLength(1);
    expect(stub.setCenterCalls[0]?.immediately).toBe(true);
    expect(stub.setCenterCalls[0]?.duration).toBe(0);
    // At zoom 17.5, wLa = 0 so lookAhead (+0.01, +0.01) has zero effect on latitude.
    expect(stub.setCenterCalls[0]?.center[1]).toBeCloseTo(39.9, 10);

    // Subsequent constant-velocity ramp steps track exact velocity without lag accumulation.
    const p2: [number, number] = [116.4 + step * 2, 39.9];
    const p3: [number, number] = [116.4 + step * 3, 39.9];
    renderer.followPlaybackSample(p2, [116.4 + 0.01, 39.9 + 0.01], cruiseZoom, { ...baseParams, frameDtMs: 16 });
    const err2 = Math.abs(p2[0] - stub.setCenterCalls.at(-1)!.center[0]);
    renderer.followPlaybackSample(p3, [116.4 + 0.01, 39.9 + 0.01], cruiseZoom, { ...baseParams, frameDtMs: 16 });
    const err3 = Math.abs(p3[0] - stub.setCenterCalls.at(-1)!.center[0]);
    expect(err3).toBeLessThan(err2);
    expect(stub.setCenterCalls.at(-1)!.center[1]).toBeCloseTo(39.9, 10);
    expect(stub.zoomAndCenterCalls).toHaveLength(1);
  });
});

function makeTestEntity(overrides: Partial<ParsedMapEntity>): ParsedMapEntity {
  const entityId = overrides.entityId ?? "person.alice";
  return {
    entityId,
    domain: "person",
    displayName: "Alice",
    rawName: "Alice",
    state: "not_home",
    locationLabel: "外出",
    subtitle: "外出",
    relativeTime: "刚刚",
    lastChanged: "2026-12-22T00:00:00Z",
    lastUpdated: "2026-12-22T00:00:00Z",
    hasLocation: true,
    wgsLng: 116.4,
    wgsLat: 39.9,
    gcjLng: 116.4,
    gcjLat: 39.9,
    isOutsideChina: false,
    coordType: "gcj02",
    focusZoom: 16,
    labelMode: "avatar",
    gpsAccuracy: null,
    entityPicture: null,
    icon: null,
    batteryLevel: null,
    sourceEntityId: null,
    isCurrentUser: false,
    currentZoneId: null,
    radius: 150,
    passive: false,
    editable: false,
    zoneColor: "#03a9f4",
    occupants: [],
    occupantCountText: "",
    rawEntity: {
      entity_id: entityId,
      state: "not_home",
      attributes: {},
      last_changed: "2026-12-22T00:00:00Z",
      last_updated: "2026-12-22T00:00:00Z",
    },
    ...overrides,
  };
}

describe("AmapMapRenderer playback fade and track layer", () => {
  function installFadeStubMap() {
    const markers: Array<{ opts: Record<string, unknown>; on: ReturnType<typeof vi.fn>; setPosition: ReturnType<typeof vi.fn> }> = [];
    const circles: Array<{ opts: Record<string, unknown>; setOptions: ReturnType<typeof vi.fn> }> = [];
    const customLayers: Array<{ canvas: HTMLCanvasElement; opts: Record<string, unknown>; setzIndex: ReturnType<typeof vi.fn>; setMap: ReturnType<typeof vi.fn> }> = [];
    const center: [number, number] = [116.4, 39.9];
    // 1 degree = 10_000 px so 0.004 deg = 40 px (< 46 and < 56), 0.02 deg = 200 px (> 56).
    const toPx = (lnglat: AMapLngLatLike): AMapPixel => {
      const [lng, lat] = toTuple(lnglat);
      return new StubPixel(500 + (lng - center[0]) * 10_000, 400 - (lat - center[1]) * 10_000);
    };
    class StubMap {
      on() {}
      off() {}
      getZoom() { return 16; }
      getCenter() { return makeLngLat(center[0], center[1]); }
      getSize() { return { width: 1000, height: 800, getWidth: () => 1000, getHeight: () => 800 }; }
      lngLatToContainer = toPx;
      lngLatToPixel = toPx;
      pixelToLngLat(p: AMapPixel) { return makeLngLat(center[0] + (p.x - 500) / 10_000, center[1] - (p.y - 400) / 10_000); }
      setFitView() {}
      setZoomAndCenter() {}
      add() {}
      remove() {}
      clearMap() {}
      destroy() {}
    }
    class StubMarker {
      on = vi.fn();
      setPosition = vi.fn();
      constructor(public opts: Record<string, unknown>) {
        markers.push(this);
      }
    }
    class StubCircle {
      setOptions = vi.fn();
      constructor(public opts: Record<string, unknown>) {
        circles.push(this);
      }
    }
    class StubCustomLayer {
      setzIndex = vi.fn();
      setMap = vi.fn();
      render?: () => void;
      constructor(public canvas: HTMLCanvasElement, public opts: Record<string, unknown>) {
        customLayers.push(this);
      }
    }
    class StubPolyline {
      constructor(public opts: Record<string, unknown>) {}
    }
    window.AMap = {
      Map: StubMap,
      Pixel: StubPixel,
      LngLat: class {
        constructor(public lng: number, public lat: number) {}
        getLng() { return this.lng; }
        getLat() { return this.lat; }
      },
      Marker: StubMarker,
      Circle: StubCircle,
      Polyline: StubPolyline,
      CustomLayer: StubCustomLayer,
      TileLayer: { Satellite: function Satellite() {}, RoadNet: function RoadNet() {}, Traffic: function Traffic() {} },
      plugin: (_p: string | string[], cb: () => void) => cb(),
    } as unknown as AMapNamespace;
    return { markers, circles, customLayers };
  }

  it("dims markers during playback, ghosts near puck when paused, keeps distant markers clickable, and preserves occluded zones", async () => {
    const stub = installFadeStubMap();
    const { renderer } = await createInitializedRenderer();

    const occupant = makeTestEntity({
      entityId: "person.home_user",
      displayName: "HomeUser",
      currentZoneId: "zone.home",
      gcjLng: 116.4,
      gcjLat: 39.9,
    });
    const homeZone = makeTestEntity({
      entityId: "zone.home",
      domain: "zone",
      displayName: "家",
      currentZoneId: null,
      gcjLng: 116.4,
      gcjLat: 39.9,
      radius: 150,
      occupants: [occupant],
    });
    // Only 10 px east of zone.home (below 34 px clearance) so it starts collision-occluded.
    const occludedZone = makeTestEntity({
      entityId: "zone.occluded",
      domain: "zone",
      displayName: "旁区",
      currentZoneId: null,
      gcjLng: 116.401,
      gcjLat: 39.9,
      radius: 100,
    });
    // 200 px east of center (far from playback puck at center).
    const farPerson = makeTestEntity({
      entityId: "person.far",
      displayName: "Far",
      currentZoneId: null,
      gcjLng: 116.42,
      gcjLat: 39.9,
    });
    const snapshot: ParsedEntitiesSnapshot = {
      people: [occupant, farPerson],
      devices: [],
      zones: [homeZone, occludedZone],
      allById: new Map([
        [occupant.entityId, occupant],
        [homeZone.entityId, homeZone],
        [occludedZone.entityId, occludedZone],
        [farPerson.entityId, farPerson],
      ]),
      hasStandaloneDevices: false,
      availableTabs: ["people", "zones"],
    };

    renderer.renderEntities({
      snapshot,
      activeTab: "people",
      selectedEntityId: null,
      config: { show_zone_radius: true, cluster_markers: false, theme_mode: "dark" },
      isDark: true,
    });

    const homeZoneEl = stub.markers.find((m) => m.opts.extData === "zone.home")!.opts.content as HTMLElement;
    const occludedZoneEl = stub.markers.find((m) => m.opts.extData === "zone.occluded")!.opts.content as HTMLElement;
    const stackEl = stub.markers.find((m) => m.opts.extData === "zone.home:occupants")!.opts.content as HTMLElement;
    const farPersonEl = stub.markers.find((m) => m.opts.extData === "person.far")!.opts.content as HTMLElement;
    const homeCircle = stub.circles.find((c) => c.opts.extData === "zone.home")!;

    expect(occludedZoneEl.getAttribute("data-zone-occluded")).toBe("true");
    expect(occludedZoneEl.style.opacity).toBe("0");

    // Set playback sample at 116.404, 39.9 (40 px from zone.home and stack, 160 px from person.far).
    const sample: PlaybackSample = {
      timestampMs: 1_000,
      gcjLng: 116.404,
      gcjLat: 39.9,
      state: "not_home",
      zoneId: null,
      zoneLabel: null,
    };
    homeCircle.setOptions.mockClear();
    renderer.setPlaybackPoint(sample);
    renderer.setPlaybackActive(true);

    expect(homeZoneEl.getAttribute("data-playback-dimmed")).toBe("playing");
    expect(homeZoneEl.style.opacity).toBe("0.06");
    expect(homeZoneEl.style.pointerEvents).toBe("none");
    expect(stackEl.getAttribute("data-playback-dimmed")).toBe("playing");
    expect(stackEl.style.opacity).toBe("0.06");
    expect(stackEl.style.pointerEvents).toBe("none");
    expect(farPersonEl.getAttribute("data-playback-dimmed")).toBe("playing");
    expect(farPersonEl.style.opacity).toBe("0.12");
    expect(farPersonEl.style.pointerEvents).toBe("none");
    expect(occludedZoneEl.style.opacity).toBe("0");
    expect(occludedZoneEl.getAttribute("data-zone-occluded")).toBe("true");
    const playingCircleOpts = homeCircle.setOptions.mock.calls.at(-1)?.[0] as { fillOpacity: number; strokeOpacity: number };
    expect(playingCircleOpts.fillOpacity).toBeCloseTo(0.09 * 0.28, 4);
    expect(playingCircleOpts.strokeOpacity).toBeCloseTo(0.56 * 0.28, 4);

    // Pause with sample still active: near (<46 px) ghosts, far stays clickable, circles soften to 0.58x.
    renderer.setPlaybackActive(false);
    expect(homeZoneEl.getAttribute("data-playback-dimmed")).toBe("near");
    expect(homeZoneEl.style.opacity).toBe("0.14");
    expect(homeZoneEl.style.pointerEvents).toBe("none");
    expect(stackEl.getAttribute("data-playback-dimmed")).toBe("near");
    expect(stackEl.style.pointerEvents).toBe("none");
    expect(farPersonEl.getAttribute("data-playback-dimmed")).toBe("paused");
    expect(farPersonEl.style.opacity).toBe("0.42");
    expect(farPersonEl.style.pointerEvents).toBe("auto");
    const pausedCircleOpts = homeCircle.setOptions.mock.calls.at(-1)?.[0] as { fillOpacity: number; strokeOpacity: number };
    expect(pausedCircleOpts.fillOpacity).toBeCloseTo(0.09 * 0.58, 4);
    expect(pausedCircleOpts.strokeOpacity).toBeCloseTo(0.56 * 0.58, 4);

    // Clearing playback sample restores visible markers and circles while keeping occluded zone hidden.
    renderer.setPlaybackPoint(null);
    for (const el of [homeZoneEl, stackEl, farPersonEl]) {
      expect(el.style.opacity).toBe("1");
      expect(el.style.transform).toBe("");
      expect(el.style.pointerEvents).toBe("auto");
      expect(el.hasAttribute("data-playback-dimmed")).toBe(false);
    }
    expect(occludedZoneEl.style.opacity).toBe("0");
    expect(occludedZoneEl.getAttribute("data-zone-occluded")).toBe("true");
    const restoredCircleOpts = homeCircle.setOptions.mock.calls.at(-1)?.[0] as { fillOpacity: number; strokeOpacity: number };
    expect(restoredCircleOpts.fillOpacity).toBeCloseTo(0.09, 4);
    expect(restoredCircleOpts.strokeOpacity).toBeCloseTo(0.56, 4);

    // clearTrack also resets active playback state.
    renderer.setPlaybackPoint(sample);
    renderer.setPlaybackActive(true);
    renderer.clearTrack();
    expect(homeZoneEl.style.opacity).toBe("1");
    expect(homeZoneEl.style.transform).toBe("");
    expect(homeZoneEl.style.pointerEvents).toBe("auto");
    expect(homeZoneEl.hasAttribute("data-playback-dimmed")).toBe(false);
    expect(occludedZoneEl.style.opacity).toBe("0");
  });

  it("raises track canvas z-index and dims anchor dots while playback is active on AmapTrackLayer", () => {
    const stub = installFadeStubMap();
    const map = new window.AMap!.Map(document.createElement("div"));
    const layer = new AmapTrackLayer();
    const pts: HistoryTrackPoint[] = [
      { timestampMs: 1_000, rawLng: 116.4, rawLat: 39.9, wgsLng: 116.4, wgsLat: 39.9, gcjLng: 116.4, gcjLat: 39.9, state: "home", zoneId: "zone.home", zoneLabel: "家" },
      { timestampMs: 2_000, rawLng: 116.42, rawLat: 39.9, wgsLng: 116.42, wgsLat: 39.9, gcjLng: 116.42, gcjLat: 39.9, state: "not_home", zoneId: null, zoneLabel: null },
    ];
    layer.setTrack(
      window.AMap!,
      map,
      [{ index: 0, path: [[116.4, 39.9], [116.42, 39.9]], startMs: 1_000, endMs: 2_000, strokeColor: "#03a9f4" }],
      [
        { point: pts[0]!, primary: true },
        { point: pts[1]!, primary: false },
      ],
      true,
      undefined,
      { legs: [], points: pts, isDark: true },
    );
    const cl = stub.customLayers[0]!;
    const anchorEls = stub.markers
      .filter((m) => m.opts.extData === "track:anchor")
      .map((m) => m.opts.content as HTMLElement);
    expect(cl.opts.zIndex).toBe(65);
    expect(anchorEls).toHaveLength(2);

    layer.setPlaybackActive(true);
    expect(cl.canvas.style.zIndex).toBe("135");
    expect(cl.setzIndex).toHaveBeenCalledWith(135);
    expect(anchorEls[0]!.style.opacity).toBe("0.38");
    expect(anchorEls[1]!.style.opacity).toBe("0.26");
    expect(anchorEls[0]!.style.pointerEvents).toBe("none");

    layer.setPlaybackActive(false);
    expect(cl.canvas.style.zIndex).toBe("");
    expect(cl.setzIndex).toHaveBeenCalledWith(65);
    expect(anchorEls[0]!.style.opacity).toBe("1");
    expect(anchorEls[1]!.style.opacity).toBe("0.78");
    expect(anchorEls[0]!.style.pointerEvents).toBe("auto");

    // Rebuilding track while active keeps foreground z-index; clear resets playback flag.
    layer.setPlaybackActive(true);
    layer.setTrack(
      window.AMap!,
      map,
      [{ index: 0, path: [[116.4, 39.9], [116.42, 39.9]], startMs: 1_000, endMs: 2_000, strokeColor: "#03a9f4" }],
      [{ point: pts[0]!, primary: true }],
      true,
      undefined,
      { legs: [], points: pts, isDark: true },
    );
    expect(stub.customLayers[1]!.opts.zIndex).toBe(135);
    expect(stub.customLayers[1]!.canvas.style.zIndex).toBe("135");
    layer.clear(map);
  });
});
