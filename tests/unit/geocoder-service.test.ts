import { afterEach, describe, expect, it, vi } from "vitest";
import { GeocoderDailyBudget, type StorageLike } from "../../src/amap/geocoder-budget";
import {
  formatCoordinateFallback,
  GEOCODER_CACHE_MAX_ENTRIES,
  GEOCODER_CACHE_STORAGE_KEY,
  GEOCODER_CACHE_TTL_MS,
  GEOCODER_MIN_INTERVAL_MS,
  GeocoderService,
  quantizeGridCell
} from "../../src/amap/geocoder-service";
import { haversineDistanceMeters } from "../../src/geo/coord-transform";
import type { AMapNamespace } from "../../src/types/amap";

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    }
  };
}

interface MockGeocoderCall {
  lnglat: [number, number];
  timestampMs: number;
  options: Record<string, unknown> | undefined;
}

function createMockAmap(options?: {
  lazyLoadPlugin?: boolean;
  responder?: (
    lnglat: [number, number],
    callback: (status: string, result: unknown) => void,
    callIndex: number
  ) => void;
}) {
  const calls: MockGeocoderCall[] = [];
  let pluginLoads = 0;
  let loadedPlugins: string[] = [];

  const responder =
    options?.responder ??
    ((lnglat, callback, callIndex) => {
      callback("complete", {
        info: "OK",
        regeocode: {
          formattedAddress: `北京市模拟街道 ${callIndex} 号 (${lnglat[1].toFixed(4)}, ${lnglat[0].toFixed(4)})`
        }
      });
    });

  class MockGeocoder {
    private readonly ctorOptions: Record<string, unknown> | undefined;

    constructor(ctorOptions?: Record<string, unknown>) {
      this.ctorOptions = ctorOptions;
    }

    getAddress(
      lnglat: [number, number],
      callback: (status: string, result: unknown) => void
    ): void {
      const callIndex = calls.length + 1;
      calls.push({
        lnglat,
        timestampMs: Date.now(),
        options: this.ctorOptions
      });
      responder(lnglat, callback, callIndex);
    }
  }

  const namespace: Record<string, unknown> = {
    plugin: vi.fn((plugins: string | string[], cb: () => void) => {
      pluginLoads += 1;
      loadedPlugins = Array.isArray(plugins) ? [...plugins] : [plugins];
      if (!namespace.Geocoder) {
        namespace.Geocoder = MockGeocoder;
      }
      cb();
    })
  };

  if (!options?.lazyLoadPlugin) {
    namespace.Geocoder = MockGeocoder;
  }

  return {
    amap: namespace as unknown as AMapNamespace,
    calls,
    getPluginLoadCount: () => pluginLoads,
    getLoadedPlugins: () => loadedPlugins
  };
}

describe("geocoder-service", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exports expected constants and formats coordinate fallback", () => {
    expect(GEOCODER_CACHE_STORAGE_KEY).toBe("ha-amap-card:geocoder-cache:v1");
    expect(GEOCODER_CACHE_TTL_MS).toBe(86_400_000);
    expect(GEOCODER_CACHE_MAX_ENTRIES).toBe(200);
    expect(GEOCODER_MIN_INTERVAL_MS).toBe(550);
    expect(formatCoordinateFallback(116.397428, 39.90923)).toBe("39.9092, 116.3974");
  });

  it("triggers 0 plugin loads and 0 Geocoder calls when enableGeocoder is false", async () => {
    const storage = createMemoryStorage();
    const mock = createMockAmap({ lazyLoadPlugin: true });
    const service = new GeocoderService({ storage });

    const res = await service.lookup({
      entityId: "person.alice",
      gcjLng: 116.397428,
      gcjLat: 39.90923,
      enableGeocoder: false,
      amap: mock.amap
    });

    expect(res).toEqual({
      status: "disabled",
      address: null,
      fallbackLabel: "39.9092, 116.3974",
      gridKey: "",
      fromCache: false,
      locked: false
    });
    expect(mock.getPluginLoadCount()).toBe(0);
    expect(mock.calls).toHaveLength(0);
    expect(service.getBudgetStatus().count).toBe(0);
  });

  it("short-circuits entities inside a zone with 0 plugin loads and 0 Geocoder calls", async () => {
    const storage = createMemoryStorage();
    const mock = createMockAmap({ lazyLoadPlugin: true });
    const service = new GeocoderService({ storage });

    const withLabel = await service.lookup({
      entityId: "person.alice",
      gcjLng: 116.397428,
      gcjLat: 39.90923,
      currentZoneId: "zone.home",
      zoneLabel: "家",
      enableGeocoder: true,
      amap: mock.amap
    });

    expect(withLabel).toEqual({
      status: "zone_shortcut",
      address: "家",
      fallbackLabel: "家",
      gridKey: "",
      fromCache: false,
      locked: false
    });

    const withoutLabel = await service.lookup({
      entityId: "person.bob",
      gcjLng: 116.397428,
      gcjLat: 39.90923,
      currentZoneId: "zone.work",
      zoneLabel: null,
      enableGeocoder: true,
      amap: mock.amap
    });

    expect(withoutLabel).toEqual({
      status: "zone_shortcut",
      address: null,
      fallbackLabel: "39.9092, 116.3974",
      gridKey: "",
      fromCache: false,
      locked: false
    });
    expect(mock.getPluginLoadCount()).toBe(0);
    expect(mock.calls).toHaveLength(0);
    expect(service.getBudgetStatus().count).toBe(0);
  });

  it("quantizes 100m grid to merge points < 40m apart, separate points > 160m apart, and send cell center coords", async () => {
    const anchor = quantizeGridCell(116.397428, 39.90923, 100);
    const pointA: [number, number] = [anchor.lng + 0.00012, anchor.lat + 0.00012];
    const pointB: [number, number] = [anchor.lng - 0.00015, anchor.lat - 0.00015];
    const pointC: [number, number] = [anchor.lng + 0.0022, anchor.lat];

    const distAB = haversineDistanceMeters(pointA[0], pointA[1], pointB[0], pointB[1]);
    const distAC = haversineDistanceMeters(pointA[0], pointA[1], pointC[0], pointC[1]);
    expect(distAB).toBeLessThan(40);
    expect(distAC).toBeGreaterThan(160);

    const cellA = quantizeGridCell(pointA[0], pointA[1], 100);
    const cellB = quantizeGridCell(pointB[0], pointB[1], 100);
    const cellC = quantizeGridCell(pointC[0], pointC[1], 100);
    expect(cellA.key).toBe(cellB.key);
    expect(cellA.lng).toBe(cellB.lng);
    expect(cellA.lat).toBe(cellB.lat);
    expect(cellC.key).not.toBe(cellA.key);

    // Clamps gridMeters >= 10
    const clamped = quantizeGridCell(116.397428, 39.90923, 3);
    expect(clamped.key.startsWith("10:")).toBe(true);

    const storage = createMemoryStorage();
    const mock = createMockAmap({ lazyLoadPlugin: true });
    const service = new GeocoderService({ storage, minIntervalMs: 0 });

    const first = await service.lookup({
      gcjLng: pointA[0],
      gcjLat: pointA[1],
      enableGeocoder: true,
      amap: mock.amap
    });
    const second = await service.lookup({
      gcjLng: pointB[0],
      gcjLat: pointB[1],
      enableGeocoder: true,
      amap: mock.amap
    });

    expect(first.status).toBe("geocoded");
    expect(first.fromCache).toBe(false);
    expect(second.status).toBe("cache_hit");
    expect(second.fromCache).toBe(true);
    expect(second.address).toBe(first.address);
    expect(mock.getPluginLoadCount()).toBe(1);
    expect(mock.getLoadedPlugins()).toEqual(["AMap.Geocoder"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.options).toEqual({ radius: 200, extensions: "base" });
    expect(mock.calls[0]?.lnglat).toEqual([cellA.lng, cellA.lat]);
  });

  it("enforces 24h TTL expiration, LRU eviction on maxEntries, and recency refresh on read hit", async () => {
    let currentMs = 1_700_000_000_000;
    const storage = createMemoryStorage();
    const mock = createMockAmap();
    const service = new GeocoderService({
      storage,
      now: () => currentMs,
      minIntervalMs: 0,
      maxEntries: 2
    });

    const p1: [number, number] = [116.39, 39.90];
    const p2: [number, number] = [116.41, 39.92];
    const p3: [number, number] = [116.43, 39.94];

    const r1 = await service.lookup({ gcjLng: p1[0], gcjLat: p1[1], enableGeocoder: true, amap: mock.amap });
    const r2 = await service.lookup({ gcjLng: p2[0], gcjLat: p2[1], enableGeocoder: true, amap: mock.amap });
    expect(r1.status).toBe("geocoded");
    expect(r2.status).toBe("geocoded");
    expect(mock.calls).toHaveLength(2);

    // Hit p1 -> refreshes p1 recency so p2 becomes oldest LRU
    currentMs += 60_000;
    const r1Hit = await service.lookup({ gcjLng: p1[0], gcjLat: p1[1], enableGeocoder: true, amap: mock.amap });
    expect(r1Hit.status).toBe("cache_hit");
    expect(r1Hit.address).toBe(r1.address);
    expect(mock.calls).toHaveLength(2);

    // Insert p3 -> evicts p2 (oldest LRU), keeps p1 and p3
    currentMs += 60_000;
    const r3 = await service.lookup({ gcjLng: p3[0], gcjLat: p3[1], enableGeocoder: true, amap: mock.amap });
    expect(r3.status).toBe("geocoded");
    expect(mock.calls).toHaveLength(3);

    // A fresh service instance reading localStorage sees p1 and p3 cached, p2 evicted
    const service2 = new GeocoderService({
      storage,
      now: () => currentMs,
      minIntervalMs: 0,
      maxEntries: 2
    });
    const r1FromReload = await service2.lookup({ gcjLng: p1[0], gcjLat: p1[1], enableGeocoder: true, amap: mock.amap });
    expect(r1FromReload.status).toBe("cache_hit");
    expect(mock.calls).toHaveLength(3);

    const r2Evicted = await service2.lookup({ gcjLng: p2[0], gcjLat: p2[1], enableGeocoder: true, amap: mock.amap });
    expect(r2Evicted.status).toBe("geocoded");
    expect(mock.calls).toHaveLength(4);

    // Advance past 24h TTL -> p2 expires and triggers a fresh remote call
    currentMs += GEOCODER_CACHE_TTL_MS + 1;
    const r2Expired = await service2.lookup({ gcjLng: p2[0], gcjLat: p2[1], enableGeocoder: true, amap: mock.amap });
    expect(r2Expired.status).toBe("geocoded");
    expect(r2Expired.fromCache).toBe(false);
    expect(mock.calls).toHaveLength(5);
  });

  it("falls back safely to in-memory cache when localStorage throws", async () => {
    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError: storage disabled");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      }
    };

    const mock = createMockAmap();
    const service = new GeocoderService({
      storage: throwingStorage,
      minIntervalMs: 0
    });

    const first = await service.lookup({
      gcjLng: 121.4737,
      gcjLat: 31.2304,
      enableGeocoder: true,
      amap: mock.amap
    });
    expect(first.status).toBe("geocoded");
    expect(mock.calls).toHaveLength(1);

    const second = await service.lookup({
      gcjLng: 121.4737,
      gcjLat: 31.2304,
      enableGeocoder: true,
      amap: mock.amap
    });
    expect(second.status).toBe("cache_hit");
    expect(second.address).toBe(first.address);
    expect(mock.calls).toHaveLength(1);

    // Also handles storage where getItem returns null but setItem throws
    const writeThrowingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      }
    };
    const service2 = new GeocoderService({
      storage: writeThrowingStorage,
      minIntervalMs: 0
    });
    const a = await service2.lookup({ gcjLng: 121.48, gcjLat: 31.24, enableGeocoder: true, amap: mock.amap });
    const b = await service2.lookup({ gcjLng: 121.48, gcjLat: 31.24, enableGeocoder: true, amap: mock.amap });
    expect(a.status).toBe("geocoded");
    expect(b.status).toBe("cache_hit");
    expect(mock.calls).toHaveLength(2);
  });

  it("enforces >= 550ms serial queue spacing and deduplicates concurrent same-grid requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00Z"));

    const storage = createMemoryStorage();
    const mock = createMockAmap({ lazyLoadPlugin: true });
    const service = new GeocoderService({ storage });

    // Concurrent calls inside the same grid cell + two distinct cells
    const anchor = quantizeGridCell(116.397428, 39.90923, 100);
    const p1a = service.lookup({
      entityId: "person.a",
      gcjLng: anchor.lng,
      gcjLat: anchor.lat,
      enableGeocoder: true,
      amap: mock.amap
    });
    const p1b = service.lookup({
      entityId: "person.b",
      gcjLng: anchor.lng + 0.00005,
      gcjLat: anchor.lat + 0.00005,
      enableGeocoder: true,
      amap: mock.amap
    });
    const p2 = service.lookup({
      entityId: "person.c",
      gcjLng: anchor.lng + 0.01,
      gcjLat: anchor.lat,
      enableGeocoder: true,
      amap: mock.amap
    });
    const p3 = service.lookup({
      entityId: "person.d",
      gcjLng: anchor.lng + 0.02,
      gcjLat: anchor.lat,
      enableGeocoder: true,
      amap: mock.amap
    });

    // Only call #1 dispatches before 550ms elapses
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(549);
    expect(mock.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(mock.calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(550);
    expect(mock.calls).toHaveLength(3);

    const [r1a, r1b, r2, r3] = await Promise.all([p1a, p1b, p2, p3]);
    expect(r1a.status).toBe("geocoded");
    expect(r1b.status).toBe("geocoded");
    expect(r1b.address).toBe(r1a.address);
    expect(r2.status).toBe("geocoded");
    expect(r3.status).toBe("geocoded");
    expect(mock.getPluginLoadCount()).toBe(1);

    expect(mock.calls[1]!.timestampMs - mock.calls[0]!.timestampMs).toBeGreaterThanOrEqual(550);
    expect(mock.calls[2]!.timestampMs - mock.calls[1]!.timestampMs).toBeGreaterThanOrEqual(550);
  });

  it("integrates GeocoderDailyBudget defaults, clamping, exhaustion fallback, and 10003/10004 next-day auto-reset", async () => {
    let nowMs = new Date(2026, 11, 15, 9, 0, 0).getTime();
    const storage = createMemoryStorage();
    const mock = createMockAmap();

    // Default cap is 100; 250 clamps to 200
    const defaultService = new GeocoderService({ storage: createMemoryStorage() });
    expect(defaultService.getBudgetStatus().cap).toBe(100);

    const service = new GeocoderService({
      storage,
      now: () => nowMs,
      minIntervalMs: 0,
      dailyCap: 250
    });
    expect(service.getBudgetStatus().cap).toBe(200);

    // Lower cap to 2 via configure()
    service.configure({ dailyCap: 2 });
    expect(service.getBudgetStatus().cap).toBe(2);

    const r1 = await service.lookup({ gcjLng: 116.30, gcjLat: 39.90, enableGeocoder: true, amap: mock.amap });
    const r2 = await service.lookup({ gcjLng: 116.32, gcjLat: 39.90, enableGeocoder: true, amap: mock.amap });
    expect(r1.status).toBe("geocoded");
    expect(r2.status).toBe("geocoded");
    expect(service.getBudgetStatus().remaining).toBe(0);

    // Exhausted budget returns budget_locked fallback with 0 extra remote calls
    const exhausted = await service.lookup({
      gcjLng: 116.34,
      gcjLat: 39.90,
      enableGeocoder: true,
      amap: mock.amap
    });
    expect(exhausted).toEqual({
      status: "budget_locked",
      address: null,
      fallbackLabel: "39.9000, 116.3400",
      gridKey: quantizeGridCell(116.34, 39.90, 100).key,
      fromCache: false,
      locked: true
    });
    expect(mock.calls).toHaveLength(2);

    // Cached entry still serves during budget exhaustion
    const cachedHit = await service.lookup({ gcjLng: 116.30, gcjLat: 39.90, enableGeocoder: true, amap: mock.amap });
    expect(cachedHit.status).toBe("cache_hit");
    expect(cachedHit.address).toBe(r1.address);
    expect(mock.calls).toHaveLength(2);

    // Remote 10003 locks the remaining day
    const storage10003 = createMemoryStorage();
    const overLimitMock = createMockAmap({
      responder: (_lnglat, callback) => {
        callback("error", { info: "DAILY_QUERY_OVER_LIMIT", infocode: "10003" });
      }
    });
    const budget10003 = new GeocoderDailyBudget({
      storage: storage10003,
      now: () => new Date(nowMs)
    });
    const lockService = new GeocoderService({
      budget: budget10003,
      storage: createMemoryStorage(),
      now: () => nowMs,
      minIntervalMs: 0
    });

    const locked10003 = await lockService.lookup({
      gcjLng: 116.36,
      gcjLat: 39.90,
      enableGeocoder: true,
      amap: overLimitMock.amap
    });
    expect(locked10003.status).toBe("budget_locked");
    expect(locked10003.address).toBeNull();
    expect(locked10003.fallbackLabel).toBe("39.9000, 116.3600");
    expect(locked10003.locked).toBe(true);
    expect(lockService.getBudgetStatus().locked).toBe(true);

    // Subsequent request on same day skips remote call completely
    const skippedSameDay = await lockService.lookup({
      gcjLng: 116.38,
      gcjLat: 39.90,
      enableGeocoder: true,
      amap: overLimitMock.amap
    });
    expect(skippedSameDay.status).toBe("budget_locked");
    expect(overLimitMock.calls).toHaveLength(1);

    // Remote 10004 also locks for the rest of the calendar day
    const freqMock = createMockAmap({
      responder: (_lnglat, callback) => {
        callback("error", "ACCESS_TOO_FREQUENT (10004)");
      }
    });
    const lockService10004 = new GeocoderService({
      storage: createMemoryStorage(),
      now: () => nowMs,
      minIntervalMs: 0
    });
    const locked10004 = await lockService10004.lookup({
      gcjLng: 116.40,
      gcjLat: 39.90,
      enableGeocoder: true,
      amap: freqMock.amap
    });
    expect(locked10004.status).toBe("budget_locked");
    expect(locked10004.locked).toBe(true);
    expect(lockService10004.getBudgetStatus().locked).toBe(true);

    // Next calendar date auto-resets lock and counter
    nowMs = new Date(2026, 11, 16, 0, 5, 0).getTime();
    expect(lockService.getBudgetStatus().locked).toBe(false);
    expect(lockService10004.getBudgetStatus().locked).toBe(false);

    const nextDay = await lockService.lookup({
      gcjLng: 116.42,
      gcjLat: 39.90,
      enableGeocoder: true,
      amap: mock.amap
    });
    expect(nextDay.status).toBe("geocoded");
  });

  it("extracts addressComponent fallback, guards timeouts, and supports clearPending and resetCache", async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();

    // addressComponent fallback when formattedAddress is empty
    const componentMock = createMockAmap({
      responder: (_lnglat, callback) => {
        callback("complete", {
          regeocode: {
            formattedAddress: "",
            addressComponent: {
              province: "上海市",
              city: "上海市",
              district: "黄浦区",
              township: "外滩街道",
              street: "中山东一路",
              streetNumber: "1号"
            }
          }
        });
      }
    });

    const service = new GeocoderService({ storage, timeoutMs: 200 });
    const compResult = await service.lookup({
      gcjLng: 121.4903,
      gcjLat: 31.2417,
      enableGeocoder: true,
      amap: componentMock.amap
    });
    expect(compResult.status).toBe("geocoded");
    expect(compResult.address).toBe("上海市黄浦区外滩街道中山东一路1号");

    // resetCache clears cached entry
    service.resetCache();
    expect(storage.store.get(GEOCODER_CACHE_STORAGE_KEY)).toBeUndefined();

    // Timeout returns error without throwing
    const hangingMock = createMockAmap({
      responder: () => {
        // Never invokes callback
      }
    });
    await vi.advanceTimersByTimeAsync(600);
    const timeoutPromise = service.lookup({
      gcjLng: 121.50,
      gcjLat: 31.25,
      enableGeocoder: true,
      amap: hangingMock.amap
    });
    await vi.advanceTimersByTimeAsync(200);
    const timedOut = await timeoutPromise;
    expect(timedOut.status).toBe("error");
    expect(timedOut.address).toBeNull();
    expect(timedOut.fallbackLabel).toBe("31.2500, 121.5000");

    // clearPending resolves queued tasks without calling Geocoder
    await vi.advanceTimersByTimeAsync(600);
    const active = service.lookup({
      gcjLng: 121.52,
      gcjLat: 31.26,
      enableGeocoder: true,
      amap: hangingMock.amap
    });
    const queued = service.lookup({
      gcjLng: 121.54,
      gcjLat: 31.27,
      enableGeocoder: true,
      amap: hangingMock.amap
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hangingMock.calls).toHaveLength(2);

    service.clearPending();
    const [activeRes, queuedRes] = await Promise.all([active, queued]);
    expect(activeRes.status).toBe("unavailable");
    expect(queuedRes.status).toBe("unavailable");
    expect(hangingMock.calls).toHaveLength(2);

    // Null amap returns unavailable on miss, while non-quota error does not lock budget
    const nullAmapRes = await service.lookup({
      gcjLng: 121.56,
      gcjLat: 31.28,
      enableGeocoder: true,
      amap: null
    });
    expect(nullAmapRes.status).toBe("unavailable");
    expect(nullAmapRes.fallbackLabel).toBe("31.2800, 121.5600");

    const nonQuotaErrorMock = createMockAmap({
      responder: (_lnglat, callback) => {
        callback("error", "INVALID_USER_KEY");
      }
    });
    await vi.advanceTimersByTimeAsync(600);
    const errRes = await service.lookup({
      gcjLng: 121.58,
      gcjLat: 31.29,
      enableGeocoder: true,
      amap: nonQuotaErrorMock.amap
    });
    expect(errRes.status).toBe("error");
    expect(errRes.locked).toBe(false);
    expect(service.getBudgetStatus().locked).toBe(false);
  });
});
