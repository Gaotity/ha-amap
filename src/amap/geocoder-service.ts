import type { AMapNamespace } from "../types/amap";
import {
  type GeocoderBudgetStatus,
  GeocoderDailyBudget,
  type GeocoderErrorInfo,
  type StorageLike,
} from "./geocoder-budget";
import { loadAllowedPlugins } from "./plugin-allowlist";

export const GEOCODER_CACHE_STORAGE_KEY = "ha-amap-card:geocoder-cache:v1";
export const GEOCODER_CACHE_TTL_MS = 86_400_000;
export const GEOCODER_CACHE_MAX_ENTRIES = 200;
export const GEOCODER_MIN_INTERVAL_MS = 550;
export const GEOCODER_REQUEST_TIMEOUT_MS = 8_000;

const M_PER_DEG = 111_320;
const QUOTA_TOKENS = ["10003", "10004", "DAILY_QUERY_OVER_LIMIT", "ACCESS_TOO_FREQUENT"] as const;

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

interface CacheEntry {
  address: string;
  cachedAtMs: number;
}

interface QueueTask {
  epoch: number;
  run: () => Promise<void>;
  cancel: () => void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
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
  if (typeof res !== "object" || res === null) {
    return null;
  }
  const regeo = (res as { regeocode?: unknown }).regeocode;
  if (typeof regeo !== "object" || regeo === null) {
    return null;
  }
  const fmt = (regeo as { formattedAddress?: unknown }).formattedAddress;
  if (typeof fmt === "string" && fmt.trim()) {
    return fmt.trim();
  }
  const comp = (regeo as { addressComponent?: unknown }).addressComponent;
  if (typeof comp !== "object" || comp === null) {
    return null;
  }
  const rec = comp as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of ["province", "city", "district", "township", "street", "streetNumber"]) {
    const v = typeof rec[k] === "string" ? (rec[k] as string).trim() : "";
    if (v && !parts.includes(v)) {
      parts.push(v);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function findToken(v: unknown): string | null {
  let s = "";
  if (typeof v === "string" || typeof v === "number") {
    s = String(v);
  } else if (v instanceof Error) {
    s = v.message;
  } else if (typeof v === "object" && v !== null) {
    try {
      s = JSON.stringify(v);
    } catch {
      return null;
    }
  }
  return s ? (QUOTA_TOKENS.find((t) => s.includes(t)) ?? null) : null;
}

function errPayload(status: string, res: unknown): GeocoderErrorInfo | string {
  if (typeof res === "object" && res !== null && !(res instanceof Error)) {
    const r = res as Record<string, unknown>;
    const tok = findToken(res) ?? findToken(status);
    return {
      infocode: typeof r.infocode === "string" || typeof r.infocode === "number" ? r.infocode : undefined,
      info: typeof r.info === "string" ? r.info : undefined,
      message: typeof r.message === "string" ? r.message : (tok ?? status),
    };
  }
  return findToken(res) ?? findToken(status) ?? (res instanceof Error ? res.message : typeof res === "string" && res ? res : status);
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
  private readonly _s: StorageLike | null;
  private readonly _n: () => number;
  private readonly _mi: number;
  private readonly _me: number;
  private readonly _tl: number;
  private readonly _tm: number;

  private readonly _m = new Map<string, CacheEntry>();
  private readonly _if = new Map<string, Promise<GeocodeLookupResult>>();
  private readonly _q: QueueTask[] = [];
  private readonly _hk = new Set<() => void>();

  private _bs = false;
  private _bz = false;
  private _qe = 0;
  private _ce = 0;
  private _lm: number | null = null;

  constructor(opts: GeocoderServiceOptions = {}) {
    this._s = opts.storage === undefined ? defaultStorage() : opts.storage;
    this._n = opts.now ?? (() => Date.now());
    this._mi = opts.minIntervalMs !== undefined && Number.isFinite(opts.minIntervalMs) ? Math.max(0, opts.minIntervalMs) : GEOCODER_MIN_INTERVAL_MS;
    this._me = opts.maxEntries !== undefined && Number.isFinite(opts.maxEntries) ? Math.max(0, Math.floor(opts.maxEntries)) : GEOCODER_CACHE_MAX_ENTRIES;
    this._tl = opts.ttlMs !== undefined && Number.isFinite(opts.ttlMs) ? Math.max(0, opts.ttlMs) : GEOCODER_CACHE_TTL_MS;
    this._tm = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) ? Math.max(1, opts.timeoutMs) : GEOCODER_REQUEST_TIMEOUT_MS;
    if (opts.budget) {
      this._b = opts.budget;
      if (opts.dailyCap !== undefined) {
        this._b.setDailyCap(opts.dailyCap);
      }
    } else {
      this._b = new GeocoderDailyBudget({ storage: this._s, dailyCap: opts.dailyCap, now: () => new Date(this._n()) });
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
    this._qe += 1;
    const pending = this._q.splice(0);
    const active = Array.from(this._hk);
    this._hk.clear();
    active.forEach((fn) => fn());
    pending.forEach((t) => t.cancel());
    this._if.clear();
  }

  resetCache(): void {
    this._ce += 1;
    this._m.clear();
    if (!this._s) {
      return;
    }
    try {
      if (typeof this._s.removeItem === "function") {
        this._s.removeItem(GEOCODER_CACHE_STORAGE_KEY);
      } else {
        this._s.setItem(GEOCODER_CACHE_STORAGE_KEY, "[]");
      }
      this._bs = false;
    } catch {
      this._bs = true;
    }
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
    const cached = this._gc(cell.key, this._n());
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
    const epoch = this._qe;
    const cEpoch = this._ce;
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

      const run = async () => {
        if (settled || epoch !== this._qe) {
          cancel();
          return;
        }
        if (!this._b.canConsume()) {
          settle(mkRes("budget_locked", null, fb, true, cell.key));
          return;
        }
        if (!(await this._wl(epoch)) || settled || epoch !== this._qe) {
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
          if (settled || epoch !== this._qe) {
            cancel();
            return;
          }
          const isLock = this._b.recordRemoteError(errPayload("error", err));
          settle(mkRes(isLock ? "budget_locked" : "error", null, fb, isLock || this._b.getStatus().locked, cell.key));
          return;
        }
        if (settled || epoch !== this._qe) {
          cancel();
          return;
        }
        const out = await this._inv(amap, cell, fb, epoch);
        if (out.addr && epoch === this._qe && cEpoch === this._ce) {
          this._sc(cell.key, out.addr, this._n());
        }
        settle(out.result);
      };

      this._q.push({ epoch, run, cancel });
      void this._drn();
    });
    return promise;
  }

  private async _drn(): Promise<void> {
    if (this._bz) {
      return;
    }
    this._bz = true;
    try {
      while (this._q.length > 0) {
        const task = this._q.shift()!;
        if (task.epoch !== this._qe) {
          task.cancel();
        } else {
          await task.run();
        }
      }
    } finally {
      this._bz = false;
      if (this._q.length > 0) {
        void this._drn();
      }
    }
  }

  private async _wl(epoch: number): Promise<boolean> {
    while (this._lm !== null) {
      if (epoch !== this._qe) {
        return false;
      }
      const rem = this._lm + this._mi - Date.now();
      if (rem <= 0) {
        return true;
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) {
            done = true;
            this._hk.delete(cancel);
            resolve();
          }
        }, rem);
        const cancel = () => {
          if (!done) {
            done = true;
            clearTimeout(t);
            this._hk.delete(cancel);
            resolve();
          }
        };
        this._hk.add(cancel);
      });
    }
    return epoch === this._qe;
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
    this._lm = Date.now();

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
        this._hk.delete(cancel);
        resolve({ result, addr });
      };
      const cancel = () => finish(mkRes("unavailable", null, fb, this._b.getStatus().locked, cell.key));
      if (epoch !== this._qe) {
        cancel();
        return;
      }
      this._hk.add(cancel);
      timer = setTimeout(() => finish(mkRes("error", null, fb, this._b.getStatus().locked, cell.key)), this._tm);

      const handleFail = (payload: GeocoderErrorInfo | string) => {
        const isLock = this._b.recordRemoteError(payload);
        finish(mkRes(isLock ? "budget_locked" : "error", null, fb, isLock || this._b.getStatus().locked, cell.key));
      };

      try {
        new Ctor({ radius: 200, extensions: "base" }).getAddress([cell.lng, cell.lat], (status, response) => {
          if (settled || epoch !== this._qe) {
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
          handleFail(errPayload(status, response));
        });
      } catch (err) {
        handleFail(errPayload("error", err));
      }
    });
  }

  private _lc(nowMs: number): void {
    if (this._s && !this._bs) {
      try {
        const raw = this._s.getItem(GEOCODER_CACHE_STORAGE_KEY);
        this._m.clear();
        if (raw === null) {
          return;
        }
        const arr = JSON.parse(raw) as unknown;
        let dirty = !Array.isArray(arr);
        if (Array.isArray(arr)) {
          for (const it of arr) {
            const r = it as { key?: unknown; address?: unknown; cachedAtMs?: unknown } | null;
            if (
              !r ||
              typeof r !== "object" ||
              typeof r.key !== "string" ||
              !r.key ||
              typeof r.address !== "string" ||
              !r.address ||
              typeof r.cachedAtMs !== "number" ||
              !Number.isFinite(r.cachedAtMs) ||
              nowMs - r.cachedAtMs >= this._tl
            ) {
              dirty = true;
              continue;
            }
            if (this._m.has(r.key)) {
              this._m.delete(r.key);
            }
            this._m.set(r.key, { address: r.address, cachedAtMs: r.cachedAtMs });
          }
          while (this._m.size > this._me) {
            const old = this._m.keys().next().value;
            if (old === undefined) {
              break;
            }
            this._m.delete(old);
            dirty = true;
          }
        }
        if (dirty) {
          this._sv();
        }
        return;
      } catch {
        this._bs = true;
      }
    }
    for (const [k, v] of this._m) {
      if (nowMs - v.cachedAtMs >= this._tl) {
        this._m.delete(k);
      }
    }
  }

  private _sv(): void {
    if (!this._s || this._bs) {
      return;
    }
    try {
      const list = Array.from(this._m, ([key, e]) => ({ key, address: e.address, cachedAtMs: e.cachedAtMs }));
      this._s.setItem(GEOCODER_CACHE_STORAGE_KEY, JSON.stringify(list));
    } catch {
      this._bs = true;
    }
  }

  private _gc(key: string, nowMs: number): string | null {
    this._lc(nowMs);
    const e = this._m.get(key);
    if (!e) {
      return null;
    }
    if (nowMs - e.cachedAtMs >= this._tl) {
      this._m.delete(key);
      this._sv();
      return null;
    }
    let last: string | undefined;
    for (const k of this._m.keys()) {
      last = k;
    }
    if (last !== key) {
      this._m.delete(key);
      this._m.set(key, e);
      this._sv();
    }
    return e.address;
  }

  private _sc(key: string, address: string, nowMs: number): void {
    this._lc(nowMs);
    if (this._me <= 0) {
      return;
    }
    if (this._m.has(key)) {
      this._m.delete(key);
    }
    while (this._m.size >= this._me) {
      const old = this._m.keys().next().value;
      if (old === undefined) {
        break;
      }
      this._m.delete(old);
    }
    this._m.set(key, { address, cachedAtMs: nowMs });
    this._sv();
  }
}
