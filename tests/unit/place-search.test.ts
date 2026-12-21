import { afterEach, describe, expect, it, vi } from "vitest";
import { GeocoderDailyBudget, type StorageLike } from "../../src/amap/geocoder-budget";
import {
  PLACE_SEARCH_BUDGET_STORAGE_KEY,
  PLACE_SEARCH_CACHE_STORAGE_KEY,
  PlaceSearchService,
} from "../../src/amap/place-search-service";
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

function createMockSearchAmap(
  handler: (keyword: string, cb: (status: string, result: unknown) => void) => void,
) {
  const calls: string[] = [];
  class MockPlaceSearch {
    search(keyword: string, cb: (status: string, result: unknown) => void) {
      calls.push(keyword);
      handler(keyword, cb);
    }
  }
  const plugin = vi.fn((_plugins: string | string[], cb: () => void) => cb());
  const amap = {
    PlaceSearch: MockPlaceSearch,
    plugin,
  } as unknown as AMapNamespace;
  return { amap, calls, plugin };
}

describe("PlaceSearchService", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns empty for blank queries without consuming budget or calling SDK", async () => {
    const storage = memStorage();
    const mock = createMockSearchAmap((_q, cb) => cb("no_data", {}));
    const svc = new PlaceSearchService({ storage, minIntervalMs: 0 });

    const res = await svc.search({ query: "   ", amap: mock.amap });
    expect(res).toEqual({ status: "empty", items: [] });
    expect(mock.calls).toHaveLength(0);
    expect(svc.getBudgetStatus().count).toBe(0);
  });

  it("searches via SDK, filters invalid coordinates, and reuses 24h LRU cache", async () => {
    let nowMs = 1_700_000_000_000;
    const storage = memStorage();
    const mock = createMockSearchAmap((_q, cb) => {
      cb("complete", {
        poiList: {
          pois: [
            {
              id: "poi-1",
              name: "星河精品咖啡",
              cityname: "北京市",
              adname: "朝阳区",
              address: "光辉路 18 号",
              location: { getLng: () => 116.4215, getLat: () => 39.9324 },
            },
            {
              id: "poi-zero",
              name: "无效零坐标",
              location: { getLng: () => 0, getLat: () => 0 },
            },
            {
              id: "poi-nan",
              name: "无效非数字",
              location: "bad,coords",
            },
          ],
        },
      });
    });

    const svc = new PlaceSearchService({ storage, now: () => nowMs, minIntervalMs: 0 });
    const first = await svc.search({ query: "  Coffee  ", amap: mock.amap });
    expect(first.status).toBe("ok");
    expect(first.items).toEqual([
      {
        id: "poi-1",
        name: "星河精品咖啡",
        address: "光辉路 18 号",
        district: "北京市朝阳区",
        gcjLng: 116.4215,
        gcjLat: 39.9324,
      },
    ]);
    expect(svc.getBudgetStatus().count).toBe(1);
    expect(storage.data.has(PLACE_SEARCH_CACHE_STORAGE_KEY)).toBe(true);

    // Case-insensitive cache hit inside 24h TTL consumes no quota and skips SDK call.
    nowMs += 3_600_000;
    const reloaded = new PlaceSearchService({ storage, now: () => nowMs, minIntervalMs: 0 });
    const cached = await reloaded.search({ query: "coffee", amap: mock.amap });
    expect(cached.status).toBe("cache_hit");
    expect(cached.items).toEqual(first.items);
    expect(mock.calls).toHaveLength(1);
    expect(reloaded.getBudgetStatus().count).toBe(1);

    // After 24h TTL expires, the service queries the SDK again.
    nowMs += 86_400_000;
    const expired = await reloaded.search({ query: "coffee", amap: mock.amap });
    expect(expired.status).toBe("ok");
    expect(mock.calls).toHaveLength(2);
  });

  it("falls back to proxy HTTP /v3/place/text when SDK errors", async () => {
    const storage = memStorage();
    const mock = createMockSearchAmap((_q, cb) => cb("error", "[object Event]"));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "1",
        pois: [
          {
            id: "http-1",
            name: "中关村软件园",
            pname: "北京市",
            cityname: "北京市",
            adname: "海淀区",
            address: "软件园广场 1 号",
            location: "116.2985,40.0482",
          },
          {
            id: "http-empty-addr",
            name: "示范大厦",
            cityname: "北京市",
            adname: [],
            address: [],
            location: "116.4102,39.9218",
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const svc = new PlaceSearchService({ storage, minIntervalMs: 0 });
    const res = await svc.search({
      query: "科技园",
      amap: mock.amap,
      amapKey: "test-js-key",
      serviceHost: "http://ha.local:8123/_AMapService",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqUrl = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(reqUrl.origin + reqUrl.pathname).toBe("http://ha.local:8123/_AMapService/v3/place/text");
    expect(reqUrl.searchParams.get("s")).toBe("rsv3");
    expect(reqUrl.searchParams.get("key")).toBe("test-js-key");
    expect(reqUrl.searchParams.get("keywords")).toBe("科技园");
    expect(reqUrl.searchParams.get("offset")).toBe("8");
    expect(reqUrl.searchParams.get("page")).toBe("1");
    expect(reqUrl.searchParams.get("extensions")).toBe("base");
    expect(res.status).toBe("ok");
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toEqual({
      id: "http-1",
      name: "中关村软件园",
      address: "软件园广场 1 号",
      district: "北京市海淀区",
      gcjLng: 116.2985,
      gcjLat: 40.0482,
    });
    expect(res.items[1]?.address).toBe("");
    expect(res.items[1]?.district).toBe("北京市");
  });

  it("locks the daily budget immediately on 10003 and skips HTTP fallback", async () => {
    const nowMs = 1_700_000_000_000;
    const storage = memStorage();
    const budget = new GeocoderDailyBudget({
      storage,
      storageKey: PLACE_SEARCH_BUDGET_STORAGE_KEY,
      dailyCap: 120,
      defaultCap: 120,
      maxCap: 200,
      now: () => new Date(nowMs),
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const mock = createMockSearchAmap((_q, cb) =>
      cb("error", { infocode: "10003", info: "DAILY_QUERY_OVER_LIMIT" }),
    );

    const svc = new PlaceSearchService({ storage, budget, now: () => nowMs, minIntervalMs: 0 });
    const first = await svc.search({
      query: "咖啡",
      amap: mock.amap,
      amapKey: "test-js-key",
      serviceHost: "http://ha.local:8123/_AMapService",
    });
    expect(first).toEqual({
      status: "budget_locked",
      items: [],
      error: "今日地点搜索配额已达上限",
    });
    expect(svc.getBudgetStatus().locked).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const second = await svc.search({ query: "公园", amap: mock.amap });
    expect(second.status).toBe("budget_locked");
    expect(mock.calls).toHaveLength(1);
  });
});
