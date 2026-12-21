import type { AMapNamespace } from "../types/amap";
import { type GeocoderBudgetStatus, GeocoderDailyBudget, type GeocoderErrorInfo, type StorageLike } from "./geocoder-budget";
import { loadAllowedPlugins } from "./plugin-allowlist";
import { PersistentLruCache, SerialQuotaQueue, defaultStorage, toQuotaErrorPayload } from "./quota-cache";

export const GEOCODER_CACHE_STORAGE_KEY = "ha-amap-card:geocoder-cache:v1";
export const GEOCODER_CACHE_TTL_MS = 86_400_000;
export const GEOCODER_CACHE_MAX_ENTRIES = 200;
export const GEOCODER_MIN_INTERVAL_MS = 550;
export const GEOCODER_REQUEST_TIMEOUT_MS = 8_000;

const M_PER_DEG = 111_320;

export interface GeocoderGridCell {
  key: string;
  lng: number;
  lat: number;
}

export interface GeocodeLookupInput {
  entityId?: string;
  gcjLng: number;
  gcjLat: number;
  currentZoneId?: string | null;
  zoneLabel?: string | null;
  enableGeocoder: boolean;
  gridMeters?: number;
  amap: AMapNamespace | null;
}

export type GeocodeLookupStatus =
  | "zone_shortcut"
  | "disabled"
  | "cache_hit"
  | "geocoded"
  | "budget_locked"
  | "unavailable"
  | "error";

export interface GeocodeLookupResult {
  status: GeocodeLookupStatus;
  address: string | null;
  fallbackLabel: string;
  gridKey: string;
  fromCache: boolean;
  locked: boolean;
}

export interface GeocoderServiceOptions {
  budget?: GeocoderDailyBudget;
  storage?: StorageLike | null;
  now?: () => number;
  minIntervalMs?: number;
  maxEntries?: number;
  ttlMs?: number;
  timeoutMs?: number;
  dailyCap?: number;
}

function validCoords(lng: number, lat: number): boolean {
  return Number.isFinite(lng) && Number.isFinite(lat) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/** Formats coordinates as a fallback label when no address is available. */
export function formatCoordinateFallback(gcjLng: number, gcjLat: number): string {
  return Number.isFinite(gcjLng) && Number.isFinite(gcjLat) ? `${gcjLat.toFixed(4)}, ${gcjLng.toFixed(4)}` : "";
}

/** Calculates a grid cell key and center coordinates for the input point. */
export function quantizeGridCell(gcjLng: number, gcjLat: number, gridMeters = 100): GeocoderGridCell {
  const m = typeof gridMeters === "number" && Number.isFinite(gridMeters) ? Math.max(10, gridMeters) : 100;
  const dLat = m / M_PER_DEG;
  const iy = Math.floor(gcjLat / dLat);
  const lat = (iy + 0.5) * dLat;
  const dLng = m / (M_PER_DEG * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  const ix = Math.floor(gcjLng / dLng);
  return { key: `${Math.round(m)}:${ix}:${iy}`, lng: (ix + 0.5) * dLng, lat };
}

function extractAddress(res: unknown): string | null {
  const regeo = (res as { regeocode?: { formattedAddress?: unknown; addressComponent?: Record<string, unknown> } } | null)?.regeocode;
  if (!regeo || typeof regeo !== "object") {
    return null;
  }
  if (typeof regeo.formattedAddress === "string" && regeo.formattedAddress.trim()) {
    return regeo.formattedAddress.trim();
  }
  const rec = regeo.addressComponent;
  if (!rec || typeof rec !== "object") {
    return null;
  }
  const parts: string[] = [];
  for (const k of ["province", "city", "district", "township", "street", "streetNumber"]) {
    const v = typeof rec[k] === "string" ? (rec[k] as string).trim() : "";
    if (v && !parts.includes(v)) {
      parts.push(v);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function mkRes(
  status: GeocodeLookupStatus,
  address: string | null,
  fallbackLabel: string,
  locked: boolean,
  gridKey = "",
  fromCache = false,
): GeocodeLookupResult {
  return { status, address, fallbackLabel, gridKey, fromCache, locked };
}

/** Finds addresses for coordinates with four protection levels against high quota use. */
export class GeocoderService {
  private readonly _b: GeocoderDailyBudget;
  private readonly _c: PersistentLruCache<string>;
  private readonly _q: SerialQuotaQueue;
  private readonly _n: () => number;
  private readonly _tm: number;
  private readonly _if = new Map<string, Promise<GeocodeLookupResult>>();

  constructor(opts: GeocoderServiceOptions = {}) {
    const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this._n = opts.now ?? (() => Date.now());
    this._tm = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) ? Math.max(1, opts.timeoutMs) : GEOCODER_REQUEST_TIMEOUT_MS;
    this._c = new PersistentLruCache<string>(
      storage,
      GEOCODER_CACHE_STORAGE_KEY,
      opts.ttlMs ?? GEOCODER_CACHE_TTL_MS,
      opts.maxEntries ?? GEOCODER_CACHE_MAX_ENTRIES,
    );
    this._q = new SerialQuotaQueue(opts.minIntervalMs ?? GEOCODER_MIN_INTERVAL_MS);
    this._b = opts.budget ?? new GeocoderDailyBudget({ storage, dailyCap: opts.dailyCap, now: () => new Date(this._n()) });
    if (opts.budget && opts.dailyCap !== undefined) {
      this._b.setDailyCap(opts.dailyCap);
    }
  }

  getBudgetStatus(): GeocoderBudgetStatus {
    return this._b.getStatus();
  }

  configure(options: { dailyCap?: number }): void {
    if ("dailyCap" in options) {
      this._b.setDailyCap(options.dailyCap);
    }
  }

  clearPending(): void {
    this._q.clearPending();
    this._if.clear();
  }

  resetCache(): void {
    this._c.reset();
  }

  async lookup(input: GeocodeLookupInput): Promise<GeocodeLookupResult> {
    const fb = formatCoordinateFallback(input.gcjLng, input.gcjLat);
    const locked = this._b.getStatus().locked;

    if (input.currentZoneId !== null && input.currentZoneId !== undefined && input.currentZoneId !== "") {
      const zl = typeof input.zoneLabel === "string" && input.zoneLabel.trim() ? input.zoneLabel.trim() : null;
      return mkRes("zone_shortcut", zl, zl ?? fb, locked);
    }
    if (input.enableGeocoder !== true) {
      return mkRes("disabled", null, fb, locked);
    }
    if (!validCoords(input.gcjLng, input.gcjLat)) {
      return mkRes("unavailable", null, fb, locked);
    }

    const cell = quantizeGridCell(input.gcjLng, input.gcjLat, input.gridMeters);
    const cached = this._c.get(cell.key, this._n());
    if (cached !== null) {
      return mkRes("cache_hit", cached, fb, locked, cell.key, true);
    }
    if (!this._b.canConsume()) {
      return mkRes("budget_locked", null, fb, true, cell.key);
    }

    const existing = this._if.get(cell.key);
    if (existing) {
      return existing.then((r) => ({ ...r, fallbackLabel: fb }));
    }
    if (!input.amap) {
      return mkRes("unavailable", null, fb, locked, cell.key);
    }

    const p = this._enq(input.amap, cell, fb);
    this._if.set(cell.key, p);
    return p;
  }

  private _enq(amap: AMapNamespace, cell: GeocoderGridCell, fb: string): Promise<GeocodeLookupResult> {
    const epoch = this._q.epoch;
    const cEpoch = this._c.epoch;
    let promise!: Promise<GeocodeLookupResult>;
    promise = new Promise<GeocodeLookupResult>((resolve) => {
      let settled = false;
      const settle = (r: GeocodeLookupResult) => {
        if (settled) {
          return;
        }
        settled = true;
        if (this._if.get(cell.key) === promise) {
          this._if.delete(cell.key);
        }
        resolve(r);
      };
      const cancel = () => settle(mkRes("unavailable", null, fb, this._b.getStatus().locked, cell.key));

      this._q.enqueue(
        epoch,
        async () => {
          if (settled || epoch !== this._q.epoch) {
            cancel();
            return;
          }
          if (!this._b.canConsume()) {
            settle(mkRes("budget_locked", null, fb, true, cell.key));
            return;
          }
          if (!(await this._q.waitRateLimit(epoch)) || settled || epoch !== this._q.epoch) {
            cancel();
            return;
          }
          if (!this._b.canConsume()) {
            settle(mkRes("budget_locked", null, fb, true, cell.key));
            return;
          }
          try {
            await loadAllowedPlugins(amap, ["AMap.Geocoder"], { enableGeocoder: true, enableZoneEdit: false, isAdmin: false }, this._tm);
          } catch (err) {
            if (settled || epoch !== this._q.epoch) {
              cancel();
              return;
            }
            const isLock = this._b.recordRemoteError(toQuotaErrorPayload("error", err));
            settle(mkRes(isLock ? "budget_locked" : "error", null, fb, isLock || this._b.getStatus().locked, cell.key));
            return;
          }
          if (settled || epoch !== this._q.epoch) {
            cancel();
            return;
          }
          const out = await this._inv(amap, cell, fb, epoch);
          if (out.addr && epoch === this._q.epoch && cEpoch === this._c.epoch) {
            this._c.set(cell.key, out.addr, this._n());
          }
          settle(out.result);
        },
        cancel,
      );
    });
    return promise;
  }

  private _inv(
    amap: AMapNamespace,
    cell: GeocoderGridCell,
    fb: string,
    epoch: number,
  ): Promise<{ result: GeocodeLookupResult; addr?: string }> {
    const Ctor = amap.Geocoder;
    if (typeof Ctor !== "function") {
      return Promise.resolve({ result: mkRes("unavailable", null, fb, this._b.getStatus().locked, cell.key) });
    }
    if (!this._b.consume()) {
      return Promise.resolve({ result: mkRes("budget_locked", null, fb, true, cell.key) });
    }
    this._q.markInvoked();

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: GeocodeLookupResult, addr?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
        }
        this._q.unregisterCancel(cancel);
        resolve({ result, addr });
      };
      const cancel = () => finish(mkRes("unavailable", null, fb, this._b.getStatus().locked, cell.key));
      if (epoch !== this._q.epoch) {
        cancel();
        return;
      }
      this._q.registerCancel(cancel);
      timer = setTimeout(() => finish(mkRes("error", null, fb, this._b.getStatus().locked, cell.key)), this._tm);

      const handleFail = (payload: GeocoderErrorInfo | string) => {
        const isLock = this._b.recordRemoteError(payload);
        finish(mkRes(isLock ? "budget_locked" : "error", null, fb, isLock || this._b.getStatus().locked, cell.key));
      };

      try {
        new Ctor({ radius: 200, extensions: "base" }).getAddress([cell.lng, cell.lat], (status, response) => {
          if (settled || epoch !== this._q.epoch) {
            cancel();
            return;
          }
          if (status === "complete") {
            const addr = extractAddress(response);
            if (addr) {
              finish(mkRes("geocoded", addr, fb, this._b.getStatus().locked, cell.key), addr);
              return;
            }
          }
          handleFail(toQuotaErrorPayload(status, response));
        });
      } catch (err) {
        handleFail(toQuotaErrorPayload("error", err));
      }
    });
  }
}
