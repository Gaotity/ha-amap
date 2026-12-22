// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AmapMapRenderer,
  computePlaybackCruiseZoom,
  type AmapRendererCallbacks,
} from "../../src/amap/map-renderer";
import { MapInitCircuitBreaker } from "../../src/amap/circuit-breaker";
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
