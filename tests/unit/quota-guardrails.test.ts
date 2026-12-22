import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CONSECUTIVE_INIT_FAILURES,
  MAX_MAP_INIT_PER_MINUTE,
  MapInitCircuitBreaker,
  mapInitCircuitBreaker,
  OVER_LIMIT_INFO,
  OVER_LIMIT_INFOCODE
} from "../../src/amap/circuit-breaker";
import {
  clampGeocoderDailyCap,
  DEFAULT_DAILY_GEOCODER_CAP,
  GeocoderDailyBudget,
  MAX_DAILY_GEOCODER_CAP,
  type StorageLike
} from "../../src/amap/geocoder-budget";
import {
  attachWebGLContextLossHandlers,
  destroyAmapInstance
} from "../../src/amap/lifecycle";
import { AmapMapRenderer } from "../../src/amap/map-renderer";
import {
  ALLOWED_AMAP_PLUGINS,
  loadAllowedPlugins,
  PluginNotAllowedError
} from "../../src/amap/plugin-allowlist";
import { ensureAMapLoaded, resetAMapLoaderForTests } from "../../src/amap/sdk-loader";
import { parseEntities } from "../../src/data/entities";
import { DEFAULT_DARK_MAP_STYLE, normalizeConfig } from "../../src/config/schema";
import { HaAmapCard, registerHaAmapCard } from "../../src/ha-amap-card";
import type { AMapNamespace } from "../../src/types/amap";
import type { HomeAssistant } from "../../src/types/config";

function walkTsFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    }
  };
}

function createMockAmapNamespace() {
  const mapOptionsSeen: Array<Record<string, unknown>> = [];
  const addedOverlays: unknown[] = [];
  const removedOverlays: unknown[] = [];
  const clusterCalls: Array<{ data: unknown[]; options: Record<string, unknown> }> = [];
  const setMapStyle = vi.fn();
  const setFitView = vi.fn();
  const setZoomAndCenter = vi.fn();
  const clearMap = vi.fn();
  const destroy = vi.fn();
  const mapAdd = vi.fn((items: unknown) => {
    if (Array.isArray(items)) {
      addedOverlays.push(...items);
    } else {
      addedOverlays.push(items);
    }
  });
  const mapRemove = vi.fn((items: unknown) => {
    if (Array.isArray(items)) {
      removedOverlays.push(...items);
    } else {
      removedOverlays.push(items);
    }
  });

  const mockMapInstance = {
    on: vi.fn(),
    off: vi.fn(),
    add: mapAdd,
    remove: mapRemove,
    clearMap,
    destroy,
    resize: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    getZoom: () => 12,
    setMapStyle,
    setFitView,
    setZoomAndCenter,
    lngLatToPixel: vi.fn((lnglat: [number, number]) => ({
      x: lnglat[0] * 1000,
      y: -lnglat[1] * 1000,
      getX: () => lnglat[0] * 1000,
      getY: () => -lnglat[1] * 1000
    })),
    pixelToLngLat: vi.fn((pixel: { x: number; y: number }) => ({
      lng: pixel.x / 1000,
      lat: -pixel.y / 1000,
      getLng: () => pixel.x / 1000,
      getLat: () => -pixel.y / 1000
    }))
  };

  const createdMarkers: Array<Record<string, unknown>> = [];
  const createdCircles: Array<Record<string, unknown>> = [];

  function MockMap(_el: HTMLElement, opts?: Record<string, unknown>) {
    mapOptionsSeen.push(opts ?? {});
    return mockMapInstance;
  }

  class MockPixel {
    constructor(
      public x: number,
      public y: number
    ) {}
    getX() {
      return this.x;
    }
    getY() {
      return this.y;
    }
  }

  class MockLngLat {
    constructor(
      public lng: number,
      public lat: number
    ) {}
    getLng() {
      return this.lng;
    }
    getLat() {
      return this.lat;
    }
  }

  class MockMarker {
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.options = opts;
      createdMarkers.push(opts);
    }
    on = vi.fn();
    off = vi.fn();
    setContent = vi.fn();
    setExtData = vi.fn();
    getPosition = () => new MockLngLat(116.4, 39.9);
  }

  class MockCircle {
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.options = opts;
      createdCircles.push(opts);
    }
    on = vi.fn();
    off = vi.fn();
  }

  class MockMarkerCluster {
    constructor(_map: unknown, data: unknown[], options: Record<string, unknown>) {
      clusterCalls.push({ data, options });
    }
    on = vi.fn();
    off = vi.fn();
    setMap = vi.fn();
    setData = vi.fn();
  }

  class MockTileLayer {
    show = vi.fn();
    hide = vi.fn();
    setMap = vi.fn();
    on = vi.fn();
    off = vi.fn();
  }

  const namespace = {
    Map: MockMap,
    Pixel: MockPixel,
    LngLat: MockLngLat,
    Marker: MockMarker,
    Circle: MockCircle,
    MarkerCluster: MockMarkerCluster,
    TileLayer: {
      Satellite: MockTileLayer,
      RoadNet: MockTileLayer,
      Traffic: MockTileLayer
    },
    plugin: vi.fn((_plugins: string | string[], cb: () => void) => cb())
  } as unknown as AMapNamespace;

  return {
    namespace,
    mapOptionsSeen,
    addedOverlays,
    removedOverlays,
    clusterCalls,
    createdMarkers,
    createdCircles,
    setMapStyle,
    setFitView,
    setZoomAndCenter,
    clearMap,
    destroy,
    mockMapInstance
  };
}

describe("quota-guardrails", () => {
  afterEach(() => {
    mapInitCircuitBreaker.manualReset();
    resetAMapLoaderForTests();
    delete window.AMap;
    delete window.forceWebGL;
    delete window._AMapSecurityConfig;
    document.body.querySelectorAll("ha-amap-card").forEach((node) => node.remove());
    document.head.querySelectorAll("script[data-ha-amap-sdk]").forEach((node) => node.remove());
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("MapInitCircuitBreaker", () => {
    it("trips OPEN on the 11th init attempt within 60s and blocks automatic triggers", () => {
      let currentMs = 1_000_000;
      const breaker = new MapInitCircuitBreaker({ now: () => currentMs });

      expect(MAX_MAP_INIT_PER_MINUTE).toBe(10);
      expect(MAX_CONSECUTIVE_INIT_FAILURES).toBe(3);

      for (let i = 0; i < 10; i += 1) {
        expect(breaker.canAttemptInit("mount")).toBe(true);
        expect(breaker.recordAttempt("mount")).toBe(true);
        breaker.recordSuccess();
        currentMs += 1_000;
      }

      expect(breaker.getState()).toBe("CLOSED");

      // 11th attempt inside 60,000ms trips OPEN
      expect(breaker.canAttemptInit("resize")).toBe(false);
      expect(breaker.getState()).toBe("OPEN");

      // Advancing time past 60s does not auto-close; all automatic triggers stay blocked
      currentMs += 120_000;
      expect(breaker.canAttemptInit("resize")).toBe(false);
      expect(breaker.canAttemptInit("visibility")).toBe(false);
      expect(breaker.canAttemptInit("online")).toBe(false);
      expect(breaker.canAttemptInit("retry")).toBe(false);

      breaker.manualReset();
      expect(breaker.getState()).toBe("CLOSED");
      expect(breaker.canAttemptInit("manual")).toBe(true);
    });

    it("slides the 60s window when attempts expire", () => {
      let currentMs = 10_000;
      const breaker = new MapInitCircuitBreaker({ now: () => currentMs });

      for (let i = 0; i < 10; i += 1) {
        expect(breaker.recordAttempt("mount")).toBe(true);
      }

      currentMs += 60_001;
      expect(breaker.canAttemptInit("mount")).toBe(true);
      expect(breaker.recordAttempt("mount")).toBe(true);
      expect(breaker.getState()).toBe("CLOSED");
    });

    it("trips OPEN on 3 consecutive failures or immediate 10003 / DAILY_QUERY_OVER_LIMIT", () => {
      const breaker = new MapInitCircuitBreaker();

      expect(breaker.recordFailure("fail 1")).toBe("CLOSED");
      expect(breaker.recordFailure("fail 2")).toBe("CLOSED");
      breaker.recordSuccess();
      expect(breaker.recordFailure("fail after reset 1")).toBe("CLOSED");
      expect(breaker.recordFailure("fail after reset 2")).toBe("CLOSED");
      expect(breaker.recordFailure("fail after reset 3")).toBe("OPEN");
      expect(breaker.canAttemptInit("online")).toBe(false);

      breaker.manualReset();
      expect(
        breaker.recordFailure({ infocode: OVER_LIMIT_INFOCODE, info: OVER_LIMIT_INFO })
      ).toBe("OPEN");
      expect(breaker.getSnapshot().reason).toBe("over_limit");

      breaker.manualReset();
      expect(breaker.recordFailure({ info: OVER_LIMIT_INFO })).toBe("OPEN");
    });

    it("prevents AmapMapRenderer init when OPEN and never passes zoomEnable false", async () => {
      const breaker = new MapInitCircuitBreaker();
      const mock = createMockAmapNamespace();
      window.AMap = mock.namespace;

      const renderer = new AmapMapRenderer({}, breaker);
      const host = document.createElement("div");

      const ok = await renderer.init({
        lightHost: host,
        amapKey: "test-key",
        mapStyle: "amap://styles/dark",
        viewMode: "2D",
        zoom: 12,
        clusterMarkers: false
      });

      expect(ok).toBe(true);
      expect(mock.mapOptionsSeen).toHaveLength(1);
      expect(mock.mapOptionsSeen[0]?.zoomEnable).toBe(true);

      breaker.recordFailure({ infocode: "10003" });
      const blocked = await renderer.init({
        lightHost: host,
        amapKey: "test-key",
        mapStyle: "amap://styles/dark",
        viewMode: "2D",
        zoom: 12,
        clusterMarkers: false,
        trigger: "online"
      });
      expect(blocked).toBe(false);
      expect(mock.mapOptionsSeen).toHaveLength(1);
      renderer.destroy();
    });
  });

  describe("AmapMapRenderer behaviors", () => {
    it("switches themes without re-init, toggles layers, avoids duplicate clustered markers, and aligns camera", async () => {
      const breaker = new MapInitCircuitBreaker();
      const mock = createMockAmapNamespace();
      window.AMap = mock.namespace;

      const renderer = new AmapMapRenderer({}, breaker);
      const host = document.createElement("div");

      await renderer.init({
        lightHost: host,
        amapKey: "test-key",
        mapStyle: "amap://styles/dark",
        viewMode: "2D",
        zoom: 12,
        clusterMarkers: true
      });

      // Style switch must not re-init AMap.Map
      renderer.setTheme(false, "amap://styles/dark", "amap://styles/whitesmoke");
      expect(mock.setMapStyle).toHaveBeenCalledWith("amap://styles/whitesmoke");
      expect(mock.mapOptionsSeen).toHaveLength(1);

      // Layer toggling adds and removes tile layers
      renderer.setLayers({ satellite: true, road_net: true, traffic: true });
      renderer.setLayers({ satellite: false, road_net: false, traffic: false });
      expect(mock.addedOverlays.length).toBe(3);
      expect(mock.removedOverlays.length).toBe(3);

      const hass: HomeAssistant = {
        states: {
          "zone.home": {
            entity_id: "zone.home",
            state: "zoning",
            attributes: { friendly_name: "家", latitude: 39.9, longitude: 116.39, radius: 100 },
            last_changed: "2026-12-14T11:00:00Z",
            last_updated: "2026-12-14T11:00:00Z"
          },
          "zone.passive": {
            entity_id: "zone.passive",
            state: "zoning",
            attributes: {
              friendly_name: "Passive",
              latitude: 39.95,
              longitude: 116.45,
              radius: 100,
              passive: true
            },
            last_changed: "2026-12-14T11:00:00Z",
            last_updated: "2026-12-14T11:00:00Z"
          },
          "person.free": {
            entity_id: "person.free",
            state: "not_home",
            attributes: {
              friendly_name: "Free",
              latitude: 39.92,
              longitude: 116.41,
              gps_accuracy: 25
            },
            last_changed: "2026-12-14T11:58:00Z",
            last_updated: "2026-12-14T11:58:00Z"
          }
        }
      };

      const snapshot = parseEntities(hass, { show_all: true, entities: [] });

      // On people tab with clusterMarkers=true: person.free goes ONLY into MarkerCluster, not standalone Marker
      renderer.renderEntities({
        snapshot,
        activeTab: "people",
        selectedEntityId: "person.free",
        config: { show_zone_radius: false, cluster_markers: true, theme_mode: "dark" },
        isDark: true
      });
      expect(mock.clusterCalls).toHaveLength(1);
      expect(mock.clusterCalls[0]?.data).toHaveLength(1);
      expect(mock.createdMarkers.some((m) => m.extData === "person.free")).toBe(false);
      // Selected person GPS accuracy circle rendered
      expect(mock.createdCircles.some((c) => c.extData === "person.free:accuracy")).toBe(true);

      // On zones tab: non-passive zone circle rendered with selected opacity/strokeWeight; passive hidden
      mock.createdCircles.length = 0;
      renderer.renderEntities({
        snapshot,
        activeTab: "zones",
        selectedEntityId: "zone.home",
        config: { show_zone_radius: false, cluster_markers: true, theme_mode: "dark" },
        isDark: true
      });
      expect(mock.createdCircles).toHaveLength(1);
      expect(mock.createdCircles[0]?.fillOpacity).toBe(0.16);
      expect(mock.createdCircles[0]?.strokeWeight).toBe(2);

      // fitAll uses [top, bottom, left, right] avoid order and FOCUS_MAX_ZOOM=17
      renderer.fitAll({
        snapshot,
        activeTab: "zones",
        layoutMode: "mobile",
        halfHeight: 380,
        fitZones: true,
        immediately: true
      });
      expect(mock.setFitView).toHaveBeenLastCalledWith(
        expect.any(Array),
        true,
        [56, 428, 44, 72],
        17
      );

      // focusEntity computes compensated center atomically
      const freePerson = snapshot.allById.get("person.free")!;
      renderer.focusEntity(freePerson, {
        layoutMode: "mobile",
        sheetVisibleHeight: 400,
        zoom: 16,
        immediately: true
      });
      expect(mock.setZoomAndCenter).toHaveBeenCalledTimes(1);
      expect(mock.setZoomAndCenter.mock.calls[0]?.[0]).toBe(16);

      renderer.destroy();
      expect(mock.clearMap).toHaveBeenCalledTimes(1);
      expect(mock.destroy).toHaveBeenCalledTimes(1);
    });

    it("applies style and layer updates made while ensureAMapLoaded is in flight", async () => {
      let insertedScript: HTMLScriptElement | null = null;
      vi.spyOn(document.head, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
        if (node instanceof HTMLScriptElement && node.hasAttribute("data-ha-amap-sdk")) {
          insertedScript = node;
        }
        return node;
      });

      const breaker = new MapInitCircuitBreaker();
      const mock = createMockAmapNamespace();
      const renderer = new AmapMapRenderer({}, breaker);
      const host = document.createElement("div");

      const initPromise = renderer.init({
        lightHost: host,
        amapKey: "test-key",
        securityJsCode: "test-code",
        mapStyle: "amap://styles/whitesmoke",
        viewMode: "2D",
        zoom: 12,
        layers: { satellite: false, road_net: false, traffic: false },
        clusterMarkers: false
      });

      expect(insertedScript).not.toBeNull();

      // Theme and layers change while SDK script load is still pending.
      renderer.setTheme(true, "amap://styles/dark", "amap://styles/whitesmoke");
      renderer.setLayers({ satellite: false, road_net: false, traffic: true });

      window.AMap = mock.namespace;
      (insertedScript as HTMLScriptElement | null)?.onload?.(new Event("load"));
      await expect(initPromise).resolves.toBe(true);

      expect(mock.mapOptionsSeen).toHaveLength(1);
      expect(mock.mapOptionsSeen[0]?.mapStyle).toBe("amap://styles/dark");
      expect(mock.setMapStyle).not.toHaveBeenCalled();
      expect(mock.addedOverlays).toHaveLength(1);

      renderer.destroy();
    });

    it("syncs dark map style on ha-amap-card when setConfig runs before hass arrives", async () => {
      registerHaAmapCard();
      let insertedScript: HTMLScriptElement | null = null;
      vi.spyOn(document.head, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
        if (node instanceof HTMLScriptElement && node.hasAttribute("data-ha-amap-sdk")) {
          insertedScript = node;
        }
        return node;
      });

      const mock = createMockAmapNamespace();
      const card = document.createElement("ha-amap-card") as HaAmapCard;
      card.getBoundingClientRect = () =>
        ({
          width: 390,
          height: 844,
          top: 0,
          left: 0,
          right: 390,
          bottom: 844,
          x: 0,
          y: 0,
          toJSON: () => ({})
        }) as DOMRect;
      document.body.appendChild(card);

      card.setConfig({
        type: "custom:ha-amap-card",
        amap_key: "test-key",
        security_js_code: "test-code",
        show_all: true
      });
      expect(insertedScript).not.toBeNull();

      card.hass = {
        user: { id: "u1", name: "Me", is_admin: true },
        themes: { darkMode: true },
        states: {}
      };

      window.AMap = mock.namespace;
      (insertedScript as HTMLScriptElement | null)?.onload?.(new Event("load"));
      await Promise.resolve();
      await Promise.resolve();
      await card.updateComplete;

      expect(mock.mapOptionsSeen).toHaveLength(1);
      expect(mock.mapOptionsSeen[0]?.mapStyle).toBe("amap://styles/dark");
      expect(card.getAttribute("data-theme")).toBe("dark");

      card.remove();
    });

    it("scopes clustered fitAll targets to entities unless fitZones is true", async () => {
      const breaker = new MapInitCircuitBreaker();
      const mock = createMockAmapNamespace();
      window.AMap = mock.namespace;

      const renderer = new AmapMapRenderer({}, breaker);
      const host = document.createElement("div");

      await renderer.init({
        lightHost: host,
        amapKey: "test-key",
        mapStyle: "amap://styles/dark",
        viewMode: "2D",
        zoom: 12,
        clusterMarkers: true
      });

      const hass: HomeAssistant = {
        states: {
          "zone.home": {
            entity_id: "zone.home",
            state: "0",
            attributes: { friendly_name: "家", latitude: 39.9, longitude: 116.39, radius: 100 },
            last_changed: "2026-12-14T11:00:00Z",
            last_updated: "2026-12-14T11:00:00Z"
          },
          "zone.work": {
            entity_id: "zone.work",
            state: "0",
            attributes: { friendly_name: "公司", latitude: 39.92, longitude: 116.46, radius: 120 },
            last_changed: "2026-12-14T11:00:00Z",
            last_updated: "2026-12-14T11:00:00Z"
          },
          "person.free": {
            entity_id: "person.free",
            state: "not_home",
            attributes: { friendly_name: "Free", latitude: 39.91, longitude: 116.41 },
            last_changed: "2026-12-14T11:58:00Z",
            last_updated: "2026-12-14T11:58:00Z"
          }
        }
      };

      const snapshot = parseEntities(hass, { show_all: true, entities: [] });
      renderer.renderEntities({
        snapshot,
        activeTab: "people",
        selectedEntityId: null,
        config: { show_zone_radius: false, cluster_markers: true, theme_mode: "dark" },
        isDark: true
      });

      mock.setFitView.mockClear();
      renderer.fitAll({
        snapshot,
        activeTab: "people",
        layoutMode: "mobile",
        halfHeight: 380,
        fitZones: false,
        immediately: true
      });

      expect(mock.setFitView).toHaveBeenCalledTimes(1);
      const firstCall = mock.setFitView.mock.calls[0];
      expect(Array.isArray(firstCall?.[0])).toBe(true);
      expect(firstCall?.[0]).toHaveLength(1);
      expect(firstCall?.[2]).toEqual([56, 428, 44, 72]);

      renderer.fitAll({
        snapshot,
        activeTab: "people",
        layoutMode: "mobile",
        halfHeight: 380,
        fitZones: true,
        immediately: true
      });

      expect(mock.setFitView).toHaveBeenCalledTimes(2);
      const secondCall = mock.setFitView.mock.calls[1];
      expect(Array.isArray(secondCall?.[0])).toBe(true);
      expect(secondCall?.[0]).toHaveLength(3);

      renderer.destroy();
    });

    it("defaults dark_map_style to amap://styles/dark and keeps custom dark style overrides", () => {
      expect(DEFAULT_DARK_MAP_STYLE).toBe("amap://styles/dark");
      expect(normalizeConfig({ amap_key: "k" }).dark_map_style).toBe("amap://styles/dark");
      expect(
        normalizeConfig({ amap_key: "k", dark_map_style: "amap://styles/grey" }).dark_map_style
      ).toBe("amap://styles/grey");
      expect(
        normalizeConfig({ amap_key: "k", dark_map_style: "amap://styles/custom123" }).dark_map_style
      ).toBe("amap://styles/custom123");
    });
  });

  describe("plugin-allowlist and sdk-loader", () => {
    it("enforces exact allowlist and feature/admin gating", async () => {
      expect(ALLOWED_AMAP_PLUGINS).toEqual([
        "AMap.MarkerCluster",
        "AMap.CircleEditor",
        "AMap.Geocoder",
        "AMap.Driving",
        "AMap.Walking",
        "AMap.GraspRoad",
        "AMap.PlaceSearch"
      ]);

      const pluginSpy = vi.fn((_plugins: string | string[], cb: () => void) => cb());
      const mockAmap = { plugin: pluginSpy } as unknown as AMapNamespace;

      await expect(
        loadAllowedPlugins(mockAmap, ["AMap.convertFrom"], {
          enableGeocoder: true,
          enableZoneEdit: true,
          isAdmin: true
        })
      ).rejects.toBeInstanceOf(PluginNotAllowedError);

      await expect(
        loadAllowedPlugins(mockAmap, ["AMap.PlaceSearch"], {
          enableGeocoder: true,
          enableZoneEdit: true,
          isAdmin: true
        })
      ).rejects.toMatchObject({ reason: "place_search_disabled" });

      await expect(
        loadAllowedPlugins(mockAmap, ["AMap.PlaceSearch"], {
          enableGeocoder: true,
          enableZoneEdit: true,
          isAdmin: true,
          enablePlaceSearch: false
        })
      ).rejects.toMatchObject({ reason: "place_search_disabled" });

      await expect(
        loadAllowedPlugins(mockAmap, ["AMap.Geocoder"], {
          enableGeocoder: false,
          enableZoneEdit: false,
          isAdmin: true
        })
      ).rejects.toBeInstanceOf(PluginNotAllowedError);

      await expect(
        loadAllowedPlugins(mockAmap, ["AMap.CircleEditor"], {
          enableGeocoder: false,
          enableZoneEdit: true,
          isAdmin: false
        })
      ).rejects.toBeInstanceOf(PluginNotAllowedError);

      for (const roadPlugin of ["AMap.Driving", "AMap.Walking", "AMap.GraspRoad"] as const) {
        await expect(
          loadAllowedPlugins(mockAmap, [roadPlugin], {
            enableGeocoder: true,
            enableZoneEdit: true,
            isAdmin: true,
            enableRoadSnap: false
          })
        ).rejects.toMatchObject({ reason: "road_snap_disabled" });
        await expect(
          loadAllowedPlugins(mockAmap, [roadPlugin], {
            enableGeocoder: true,
            enableZoneEdit: true,
            isAdmin: true
          })
        ).rejects.toMatchObject({ reason: "road_snap_disabled" });
      }

      expect(pluginSpy).not.toHaveBeenCalled();

      await loadAllowedPlugins(
        mockAmap,
        ["AMap.Driving", "AMap.Walking", "AMap.GraspRoad"],
        {
          enableGeocoder: false,
          enableZoneEdit: false,
          isAdmin: false,
          enableRoadSnap: true
        }
      );
      expect(pluginSpy).toHaveBeenCalledTimes(1);
      pluginSpy.mockClear();

      await loadAllowedPlugins(mockAmap, ["AMap.PlaceSearch"], {
        enableGeocoder: false,
        enableZoneEdit: false,
        isAdmin: false,
        enablePlaceSearch: true
      });
      expect(pluginSpy).toHaveBeenCalledTimes(1);
      expect(pluginSpy.mock.calls[0]?.[0]).toEqual(["AMap.PlaceSearch"]);
      pluginSpy.mockClear();

      await loadAllowedPlugins(mockAmap, ["AMap.MarkerCluster"], {
        enableGeocoder: false,
        enableZoneEdit: false,
        isAdmin: false
      });
      expect(pluginSpy).toHaveBeenCalledTimes(1);
      expect(pluginSpy.mock.calls[0]?.[0]).toEqual(["AMap.MarkerCluster"]);
    });

    it("writes forceWebGL and _AMapSecurityConfig synchronously before script insertion and handles 15s timeout", async () => {
      vi.useFakeTimers();

      const insertedScripts: HTMLScriptElement[] = [];
      const observedBeforeAppend: Array<{ forceWebGL?: boolean; security?: unknown; src?: string }> = [];
      const removedCalls: HTMLScriptElement[] = [];

      vi.spyOn(document.head, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
        if (node instanceof HTMLScriptElement && node.hasAttribute("data-ha-amap-sdk")) {
          const scriptNode: HTMLScriptElement = node;
          observedBeforeAppend.push({
            forceWebGL: window.forceWebGL,
            security: window._AMapSecurityConfig,
            src: scriptNode.src
          });
          vi.spyOn(scriptNode, "remove").mockImplementation(() => {
            removedCalls.push(scriptNode);
          });
          insertedScripts.push(scriptNode);
        }
        return node;
      });

      const p1 = ensureAMapLoaded({
        amapKey: "my-key",
        securityJsCode: "my-scode",
        plugins: []
      });
      // Concurrent second call shares singleton script tag
      const p2 = ensureAMapLoaded({
        amapKey: "my-key",
        securityJsCode: "my-scode",
        plugins: []
      });

      expect(observedBeforeAppend).toHaveLength(1);
      expect(observedBeforeAppend[0]?.forceWebGL).toBe(true);
      expect(observedBeforeAppend[0]?.security).toEqual({ securityJsCode: "my-scode" });
      expect(observedBeforeAppend[0]?.src).toBe("https://webapi.amap.com/maps?v=2.0&key=my-key");
      expect(insertedScripts).toHaveLength(1);

      const caught1 = expect(p1).rejects.toThrow(/timeout/i);
      const caught2 = expect(p2).rejects.toThrow(/timeout/i);
      await vi.advanceTimersByTimeAsync(15_000);
      await Promise.all([caught1, caught2]);

      expect(removedCalls).toHaveLength(1);

      // Retry after timeout inserts a fresh script tag (loadingPromise was reset)
      const p3 = ensureAMapLoaded({
        amapKey: "my-key",
        serviceHost: "/_AMapService",
        plugins: []
      });
      expect(insertedScripts).toHaveLength(2);
      expect(observedBeforeAppend[1]?.security).toEqual({
        serviceHost: `${window.location.origin.replace(/\/+$/, "")}/_AMapService`,
      });

      const mock = createMockAmapNamespace();
      window.AMap = mock.namespace;
      insertedScripts[1]?.onload?.(new Event("load"));
      await expect(p3).resolves.toBe(mock.namespace);
    });
  });

  describe("GeocoderDailyBudget", () => {
    it("clamps daily cap to 0..200 and rolls over on local calendar date", () => {
      expect(DEFAULT_DAILY_GEOCODER_CAP).toBe(100);
      expect(MAX_DAILY_GEOCODER_CAP).toBe(200);
      expect(clampGeocoderDailyCap(undefined)).toBe(100);
      expect(clampGeocoderDailyCap(50)).toBe(50);
      expect(clampGeocoderDailyCap(350)).toBe(200);
      expect(clampGeocoderDailyCap(-10)).toBe(0);

      const storage = createMemoryStorage();
      let nowDate = new Date(2026, 11, 14, 10, 0, 0); // Dec 14 local time
      const budget = new GeocoderDailyBudget({
        storage,
        dailyCap: 250, // clamped to 200
        now: () => nowDate
      });

      expect(budget.getDailyCap()).toBe(200);
      for (let i = 0; i < 200; i += 1) {
        expect(budget.consume()).toBe(true);
      }
      expect(budget.canConsume()).toBe(false);
      expect(budget.consume()).toBe(false);
      expect(budget.getStatus().remaining).toBe(0);

      // Next local calendar day auto-resets counter
      nowDate = new Date(2026, 11, 15, 0, 1, 0);
      expect(budget.canConsume()).toBe(true);
      expect(budget.getStatus().count).toBe(0);

      // Remote 10003/10004 locks for the rest of today
      expect(budget.recordRemoteError({ infocode: "10003" })).toBe(true);
      expect(budget.canConsume()).toBe(false);

      nowDate = new Date(2026, 11, 16, 8, 0, 0);
      expect(budget.canConsume()).toBe(true);
    });
  });

  describe("lifecycle", () => {
    it("cleans up overlays, listeners, map, WebGL context, and prevents default on webglcontextlost", () => {
      const loseContext = vi.fn();
      const canvas = document.createElement("canvas");
      vi.spyOn(canvas, "getContext").mockReturnValue({
        getExtension: vi.fn(() => ({ loseContext }))
      } as unknown as WebGLRenderingContext);

      const lightHost = document.createElement("div");
      lightHost.appendChild(canvas);

      const onLost = vi.fn();
      const unbind = attachWebGLContextLossHandlers({
        lightHost,
        onContextLost: onLost
      });

      const lostEvent = new Event("webglcontextlost", { cancelable: true });
      canvas.dispatchEvent(lostEvent);
      expect(lostEvent.defaultPrevented).toBe(true);
      expect(onLost).toHaveBeenCalledTimes(1);

      const cleanupListener = vi.fn();
      const close = vi.fn();
      const setMap = vi.fn();
      const remove = vi.fn();
      const clearMap = vi.fn();
      const destroy = vi.fn();
      const overlay = { on: vi.fn(), off: vi.fn() };

      destroyAmapInstance({
        map: {
          remove,
          clearMap,
          destroy
        } as unknown as NonNullable<Parameters<typeof destroyAmapInstance>[0]["map"]>,
        lightHost,
        overlays: [overlay],
        cluster: { setMap, on: vi.fn(), off: vi.fn(), setData: vi.fn() },
        circleEditor: { close, open: vi.fn(), on: vi.fn(), off: vi.fn() },
        cleanupListeners: [unbind, cleanupListener]
      });

      expect(cleanupListener).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(setMap).toHaveBeenCalledWith(null);
      expect(remove).toHaveBeenCalledWith([overlay]);
      expect(clearMap).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(loseContext).toHaveBeenCalledTimes(1);
      expect(lightHost.innerHTML).toBe("");
    });
  });

  describe("static source scan across src/**/*.ts", () => {
    it("forbids banned AMap APIs, duplicate .plugin( calls, and zoomEnable: false", () => {
      const srcRoot = path.resolve(process.cwd(), "src");
      const files = walkTsFiles(srcRoot);
      expect(files.length).toBeGreaterThan(0);

      const forbiddenTokens = [
        "AMap.convertFrom",
        "AutoComplete",
        "Autocomplete",
        "Riding",
        "Transfer",
        "TruckDriving",
        "Weather",
        "DistrictSearch",
        "Geolocation"
      ];
      const roadSnapOnlyTokens = ["Driving", "Walking", "GraspRoad"];
      const roadSnapAllowedFiles = new Set([
        "src/amap/plugin-allowlist.ts",
        "src/amap/road-snap-service.ts",
        "src/types/amap.d.ts"
      ]);
      const placeSearchAllowedFiles = new Set([
        "src/amap/plugin-allowlist.ts",
        "src/amap/place-search-service.ts",
        "src/types/amap.d.ts"
      ]);

      const pluginCallFiles: string[] = [];

      for (const filePath of files) {
        const relPath = path.relative(process.cwd(), filePath).replace(/\\/g, "/");
        const content = fs.readFileSync(filePath, "utf8");

        for (const token of forbiddenTokens) {
          expect(content, `${relPath} must not contain ${token}`).not.toContain(token);
        }
        if (!roadSnapAllowedFiles.has(relPath)) {
          for (const token of roadSnapOnlyTokens) {
            expect(content, `${relPath} must not contain ${token}`).not.toContain(token);
          }
        }
        if (!placeSearchAllowedFiles.has(relPath)) {
          expect(content, `${relPath} must not contain PlaceSearch`).not.toContain("PlaceSearch");
        }

        expect(content, `${relPath} must not disable zoomEnable`).not.toMatch(
          /zoomEnable\s*:\s*false/
        );

        if (content.includes(".plugin(")) {
          pluginCallFiles.push(relPath);
        }
      }

      expect(pluginCallFiles).toEqual(["src/amap/plugin-allowlist.ts"]);
    });
  });
});
