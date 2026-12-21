import type { AMapNamespace, AMapPlaceSearchPoi, AMapPlaceSearchResult } from "../types/amap";
import { GeocoderDailyBudget, type GeocoderBudgetStatus, type StorageLike } from "./geocoder-budget";
import { fetchAmapRaw } from "./http-client";
import { loadAllowedPlugins } from "./plugin-allowlist";
import { PersistentLruCache, SerialQuotaQueue, defaultStorage, toQuotaErrorPayload } from "./quota-cache";
import { normalizeServiceHost } from "./sdk-loader";

export const PLACE_SEARCH_CACHE_STORAGE_KEY = "ha-amap-card:place-search-cache:v1";
export const PLACE_SEARCH_BUDGET_STORAGE_KEY = "ha-amap-card:place-search-budget:v1";
const CACHE_TTL_MS = 86_400_000;
const CACHE_MAX_ENTRIES = 60;
const MIN_INTERVAL_MS = 200;
const TIMEOUT_MS = 10_000;
const DAILY_CAP = 120;
const LOCK_MSG = "今日地点搜索配额已达上限";
const ERR_MSG = "地点搜索暂时不可用";

export interface PlaceSearchResultItem {
  id: string;
  name: string;
  address: string;
  district: string;
  gcjLng: number;
  gcjLat: number;
}

export type PoiItem = PlaceSearchResultItem;

export type PlaceSearchStatus = "ok" | "empty" | "cache_hit" | "budget_locked" | "error";

export interface PlaceSearchResponse {
  status: PlaceSearchStatus;
  items: PlaceSearchResultItem[];
  error?: string;
}

export interface PlaceSearchInput {
  query: string;
  amap: AMapNamespace | null;
  centerHint?: [number, number];
  amapKey?: string;
  serviceHost?: string;
}

export interface PlaceSearchServiceOptions {
  budget?: GeocoderDailyBudget;
  storage?: StorageLike | null;
  now?: () => number;
  minIntervalMs?: number;
  maxEntries?: number;
  ttlMs?: number;
  timeoutMs?: number;
  dailyCap?: number;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseLngLat(location: AMapPlaceSearchPoi["location"]): [number, number] | null {
  let lng = NaN;
  let lat = NaN;
  if (typeof location === "string") {
    const parts = location.split(",");
    if (parts.length >= 2) {
      lng = Number(parts[0]);
      lat = Number(parts[1]);
    }
  } else if (location && typeof location === "object") {
    const rec = location as { lng?: unknown; lat?: unknown; getLng?: () => number; getLat?: () => number };
    lng = typeof rec.getLng === "function" ? rec.getLng() : Number(rec.lng);
    lat = typeof rec.getLat === "function" ? rec.getLat() : Number(rec.lat);
  }
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
    return null;
  }
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
    return null;
  }
  if (Math.abs(lng) < 1e-6 && Math.abs(lat) < 1e-6) {
    return null;
  }
  return [lng, lat];
}

function normalizePois(rawPois: unknown): PlaceSearchResultItem[] {
  if (!Array.isArray(rawPois)) {
    return [];
  }
  const items: PlaceSearchResultItem[] = [];
  for (const entry of rawPois) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const poi = entry as AMapPlaceSearchPoi;
    const name = asText(poi.name);
    const coords = parseLngLat(poi.location);
    if (!name || !coords) {
      continue;
    }
    const [gcjLng, gcjLat] = coords;
    const city = asText(poi.cityname) || asText(poi.pname);
    const adname = asText(poi.adname);
    const districtParts: string[] = [];
    if (city) {
      districtParts.push(city);
    }
    if (adname && adname !== city) {
      districtParts.push(adname);
    }
    const id = asText(poi.id) || `${name}:${gcjLng.toFixed(5)},${gcjLat.toFixed(5)}`;
    items.push({
      id,
      name,
      address: asText(poi.address),
      district: districtParts.join(""),
      gcjLng,
      gcjLat,
    });
  }
  return items;
}

/** Searches AMap places on direct user action with LRU cache and daily quota limits. */
export class PlaceSearchService {
  private readonly _b: GeocoderDailyBudget;
  private readonly _c: PersistentLruCache<PlaceSearchResultItem[]>;
  private readonly _q: SerialQuotaQueue;
  private readonly _n: () => number;
  private readonly _tm: number;

  constructor(opts: PlaceSearchServiceOptions = {}) {
    const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this._n = opts.now ?? (() => Date.now());
    this._tm = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(1, opts.timeoutMs)
      : TIMEOUT_MS;
    this._c = new PersistentLruCache<PlaceSearchResultItem[]>(
      storage,
      PLACE_SEARCH_CACHE_STORAGE_KEY,
      opts.ttlMs ?? CACHE_TTL_MS,
      opts.maxEntries ?? CACHE_MAX_ENTRIES,
    );
    this._q = new SerialQuotaQueue(opts.minIntervalMs ?? MIN_INTERVAL_MS);
    this._b = opts.budget ?? new GeocoderDailyBudget({
      storage,
      storageKey: PLACE_SEARCH_BUDGET_STORAGE_KEY,
      dailyCap: opts.dailyCap ?? DAILY_CAP,
      defaultCap: DAILY_CAP,
      maxCap: 200,
      now: () => new Date(this._n()),
    });
  }

  getBudgetStatus(): GeocoderBudgetStatus {
    return this._b.getStatus();
  }

  clearPending(): void {
    this._q.clearPending();
  }

  resetCache(): void {
    this._c.reset();
  }

  async search(input: PlaceSearchInput): Promise<PlaceSearchResponse> {
    const trimmed = input.query.trim();
    if (!trimmed) {
      return { status: "empty", items: [] };
    }

    const cacheKey = trimmed.toLowerCase();
    const cached = this._c.get(cacheKey, this._n());
    if (cached !== null) {
      return { status: "cache_hit", items: cached };
    }

    if (!this._b.canConsume()) {
      return { status: "budget_locked", items: [], error: LOCK_MSG };
    }

    const epoch = this._q.epoch;
    const cEpoch = this._c.epoch;
    return new Promise<PlaceSearchResponse>((resolve) => {
      let settled = false;
      const settle = (res: PlaceSearchResponse) => {
        if (!settled) {
          settled = true;
          resolve(res);
        }
      };
      const cancel = () => settle({ status: "empty", items: [] });

      this._q.enqueue(
        epoch,
        async () => {
          if (settled || epoch !== this._q.epoch) {
            cancel();
            return;
          }
          const hit = this._c.get(cacheKey, this._n());
          if (hit !== null) {
            settle({ status: "cache_hit", items: hit });
            return;
          }
          if (!this._b.canConsume()) {
            settle({ status: "budget_locked", items: [], error: LOCK_MSG });
            return;
          }
          if (!(await this._q.waitRateLimit(epoch)) || settled || epoch !== this._q.epoch) {
            cancel();
            return;
          }
          if (!this._b.consume()) {
            settle({ status: "budget_locked", items: [], error: LOCK_MSG });
            return;
          }
          this._q.markInvoked();

          const res = await this._run(trimmed, cacheKey, input, epoch, cEpoch);
          settle(res);
        },
        cancel,
      );
    });
  }

  private async _run(
    trimmed: string,
    cacheKey: string,
    input: PlaceSearchInput,
    epoch: number,
    cEpoch: number,
  ): Promise<PlaceSearchResponse> {
    const saveAndReturn = (items: PlaceSearchResultItem[]): PlaceSearchResponse => {
      if (items.length === 0) {
        return { status: "empty", items: [] };
      }
      if (epoch === this._q.epoch && cEpoch === this._c.epoch) {
        this._c.set(cacheKey, items, this._n());
      }
      return { status: "ok", items };
    };

    const sdkOutcome = await this._runSdk(trimmed, input.amap, epoch);
    if (epoch !== this._q.epoch) {
      return { status: "empty", items: [] };
    }
    if (sdkOutcome.kind === "ok") {
      return saveAndReturn(sdkOutcome.items);
    }
    if (sdkOutcome.kind === "locked") {
      return { status: "budget_locked", items: [], error: LOCK_MSG };
    }

    const host = normalizeServiceHost(input.serviceHost);
    const key = (input.amapKey ?? "").trim();
    if (host && key) {
      const httpOutcome = await this._runProxy(trimmed, host, key, epoch);
      if (epoch !== this._q.epoch) {
        return { status: "empty", items: [] };
      }
      if (httpOutcome.kind === "ok") {
        return saveAndReturn(httpOutcome.items);
      }
      if (httpOutcome.kind === "locked") {
        return { status: "budget_locked", items: [], error: LOCK_MSG };
      }
    }

    return { status: "error", items: [], error: ERR_MSG };
  }

  private async _runSdk(
    trimmed: string,
    amap: AMapNamespace | null,
    epoch: number,
  ): Promise<{ kind: "ok"; items: PlaceSearchResultItem[] } | { kind: "locked" } | { kind: "error" }> {
    if (!amap) {
      return { kind: "error" };
    }
    try {
      await loadAllowedPlugins(
        amap,
        ["AMap.PlaceSearch"],
        { enableGeocoder: false, enableZoneEdit: false, isAdmin: false, enablePlaceSearch: true },
        this._tm,
      );
    } catch (err) {
      if (epoch !== this._q.epoch) {
        return { kind: "error" };
      }
      return this._b.recordRemoteError(toQuotaErrorPayload("error", err))
        ? { kind: "locked" }
        : { kind: "error" };
    }

    if (epoch !== this._q.epoch) {
      return { kind: "error" };
    }
    const Ctor = amap.PlaceSearch;
    if (typeof Ctor !== "function") {
      return { kind: "error" };
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (
        out: { kind: "ok"; items: PlaceSearchResultItem[] } | { kind: "locked" } | { kind: "error" },
      ) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
        }
        this._q.unregisterCancel(cancel);
        resolve(out);
      };
      const cancel = () => finish({ kind: "error" });
      this._q.registerCancel(cancel);
      timer = setTimeout(() => finish({ kind: "error" }), this._tm);

      try {
        new Ctor({ pageSize: 8, pageIndex: 1, extensions: "base" }).search(trimmed, (status, res) => {
          if (settled || epoch !== this._q.epoch) {
            return;
          }
          if (status === "complete") {
            const parsed = res as AMapPlaceSearchResult | null;
            finish({ kind: "ok", items: normalizePois(parsed?.poiList?.pois) });
            return;
          }
          if (status === "no_data") {
            finish({ kind: "ok", items: [] });
            return;
          }
          const isLock = this._b.recordRemoteError(toQuotaErrorPayload(status, res));
          finish(isLock ? { kind: "locked" } : { kind: "error" });
        });
      } catch (err) {
        const isLock = this._b.recordRemoteError(toQuotaErrorPayload("error", err));
        finish(isLock ? { kind: "locked" } : { kind: "error" });
      }
    });
  }

  private async _runProxy(
    trimmed: string,
    host: string,
    key: string,
    epoch: number,
  ): Promise<{ kind: "ok"; items: PlaceSearchResultItem[] } | { kind: "locked" } | { kind: "error" }> {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const cancel = () => controller?.abort();
    const timer = setTimeout(cancel, this._tm);
    this._q.registerCancel(cancel);
    try {
      const resp = await fetchAmapRaw<{ status?: string; info?: string; infocode?: string | number; pois?: unknown }>(
        `${host}/v3/place/text`,
        {
          query: {
            s: "rsv3",
            key,
            keywords: trimmed,
            offset: 8,
            page: 1,
            extensions: "base",
          },
          timeout: this._tm,
          ...(controller ? { signal: controller.signal } : {}),
        },
      );
      if (!resp.ok || epoch !== this._q.epoch) {
        return { kind: "error" };
      }
      const data = (resp._data !== undefined ? resp._data : await resp.json()) as {
        status?: string;
        info?: string;
        infocode?: string | number;
        pois?: unknown;
      };
      if (data.status !== "1") {
        const isLock = this._b.recordRemoteError(toQuotaErrorPayload("error", data));
        return isLock ? { kind: "locked" } : { kind: "error" };
      }
      return { kind: "ok", items: normalizePois(data.pois) };
    } catch (err) {
      const isLock = this._b.recordRemoteError(toQuotaErrorPayload("error", err));
      return isLock ? { kind: "locked" } : { kind: "error" };
    } finally {
      clearTimeout(timer);
      this._q.unregisterCancel(cancel);
    }
  }
}

export { PlaceSearchService as PoiSearchService };
