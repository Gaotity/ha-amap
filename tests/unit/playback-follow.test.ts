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

  window.AMap = {
    Map: StubMap,
    Pixel: StubPixel,
    LngLat: class {
      constructor(public lng: number, public lat: number) {}
      getLng() { return this.lng; }
      getLat() { return this.lat; }
    },
    Marker: class {},
    Circle: class {},
    TileLayer: { Satellite: class {}, RoadNet: class {}, Traffic: class {} },
    plugin: (_p: string | string[], cb: () => void) => cb(),
  } as unknown as AMapNamespace;

  return {
    zoomAndCenterCalls,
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
  it("maps bounding-box diagonal tiers and pulls zoomed-in views out", () => {
    // ~15.5 km diagonal (>= 12 km -> 11.2)
    expect(computePlaybackCruiseZoom([[116.3, 39.9], [116.45, 39.98]], 15)).toBe(11.2);
    // ~6.5 km diagonal (>= 5 km -> 11.8)
    expect(computePlaybackCruiseZoom([[116.35, 39.9], [116.41, 39.935]], 15)).toBe(11.8);
    // ~3.0 km diagonal (>= 2 km -> 12.4)
    expect(computePlaybackCruiseZoom([[116.38, 39.9], [116.41, 39.915]], 15)).toBe(12.4);
    // ~0.9 km diagonal (< 2 km -> 13.2)
    expect(computePlaybackCruiseZoom([[116.4, 39.9], [116.408, 39.905]], 15)).toBe(13.2);
  });

  it("keeps moderate zoomed-out views and gently frames world-level views", () => {
    // Target is 13.2, floor is 12.0.
    expect(computePlaybackCruiseZoom([[116.4, 39.9], [116.405, 39.903]], 12.6)).toBe(12.6);
    expect(computePlaybackCruiseZoom([[116.4, 39.9], [116.405, 39.903]], 6)).toBe(12);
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
    expect(cruiseZoom).toBe(13.2);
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

  it("fires onUserMapInteraction on gestures and removes all listeners on destroy", async () => {
    const stub = installStubMap({});
    const onUserMapInteraction = vi.fn();
    const { host, renderer } = await createInitializedRenderer({ onUserMapInteraction });

    host.dispatchEvent(new Event("wheel"));
    host.dispatchEvent(new Event("pointerdown"));
    host.dispatchEvent(new Event("touchstart"));
    stub.emit("dragstart");
    expect(onUserMapInteraction).toHaveBeenCalledTimes(4);
    expect(stub.getListenerCount("dragstart")).toBe(1);

    renderer.destroy();
    host.dispatchEvent(new Event("wheel"));
    host.dispatchEvent(new Event("pointerdown"));
    host.dispatchEvent(new Event("touchstart"));
    stub.emit("dragstart");
    expect(onUserMapInteraction).toHaveBeenCalledTimes(4);
    expect(stub.getListenerCount("dragstart")).toBe(0);
  });
});
