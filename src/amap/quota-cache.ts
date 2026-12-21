import type { GeocoderErrorInfo, StorageLike } from "./geocoder-budget";

const QUOTA_TOKENS = ["10003", "10004", "DAILY_QUERY_OVER_LIMIT", "ACCESS_TOO_FREQUENT"] as const;

/** Returns browser localStorage or null when storage access fails. */
export function defaultStorage(): StorageLike | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

function findToken(v: unknown): string | null {
  const s =
    typeof v === "string" || typeof v === "number"
      ? String(v)
      : v instanceof Error
        ? v.message
        : typeof v === "object" && v !== null
          ? (() => {
              try {
                return JSON.stringify(v);
              } catch {
                return "";
              }
            })()
          : "";
  return s ? (QUOTA_TOKENS.find((t) => s.includes(t)) ?? null) : null;
}

/** Converts AMap callback errors into quota budget error payloads. */
export function toQuotaErrorPayload(status: string, res: unknown): GeocoderErrorInfo | string {
  if (typeof res === "object" && res !== null && !(res instanceof Error)) {
    const r = res as Record<string, unknown>;
    return {
      infocode: typeof r.infocode === "string" || typeof r.infocode === "number" ? r.infocode : undefined,
      info: typeof r.info === "string" ? r.info : undefined,
      message: typeof r.message === "string" ? r.message : (findToken(res) ?? findToken(status) ?? status),
    };
  }
  return findToken(res) ?? findToken(status) ?? (res instanceof Error ? res.message : typeof res === "string" && res ? res : status);
}

interface LruItem<T> {
  k: string;
  v: T;
  t: number;
}

/** Stores TTL-bounded LRU entries in localStorage with in-memory fallback. */
export class PersistentLruCache<T> {
  private readonly _s: StorageLike | null;
  private readonly _k: string;
  private readonly _tl: number;
  private readonly _me: number;
  private readonly _m = new Map<string, { v: T; t: number }>();
  private _bs = false;
  epoch = 0;

  constructor(storage: StorageLike | null, key: string, ttlMs: number, maxEntries: number) {
    this._s = storage;
    this._k = key;
    this._tl = Math.max(0, ttlMs);
    this._me = Math.max(0, Math.floor(maxEntries));
  }

  private _ld(nowMs: number): void {
    if (this._s && !this._bs) {
      try {
        const raw = this._s.getItem(this._k);
        this._m.clear();
        if (raw === null) {
          return;
        }
        const arr = JSON.parse(raw) as unknown;
        let dirty = !Array.isArray(arr);
        if (Array.isArray(arr)) {
          for (const it of arr) {
            const r = it as Partial<LruItem<T>> | null;
            if (!r || typeof r !== "object" || typeof r.k !== "string" || !r.k || typeof r.t !== "number" || !Number.isFinite(r.t) || nowMs - r.t >= this._tl || r.v === undefined) {
              dirty = true;
              continue;
            }
            this._m.delete(r.k);
            this._m.set(r.k, { v: r.v, t: r.t });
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
    for (const [k, e] of this._m) {
      if (nowMs - e.t >= this._tl) {
        this._m.delete(k);
      }
    }
  }

  private _sv(): void {
    if (!this._s || this._bs) {
      return;
    }
    try {
      this._s.setItem(this._k, JSON.stringify(Array.from(this._m, ([k, e]) => ({ k, v: e.v, t: e.t }))));
    } catch {
      this._bs = true;
    }
  }

  get(key: string, nowMs: number): T | null {
    this._ld(nowMs);
    const e = this._m.get(key);
    if (!e) {
      return null;
    }
    if (nowMs - e.t >= this._tl) {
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
    return e.v;
  }

  set(key: string, val: T, nowMs: number): void {
    this._ld(nowMs);
    if (this._me <= 0) {
      return;
    }
    this._m.delete(key);
    while (this._m.size >= this._me) {
      const old = this._m.keys().next().value;
      if (old === undefined) {
        break;
      }
      this._m.delete(old);
    }
    this._m.set(key, { v: val, t: nowMs });
    this._sv();
  }

  reset(): void {
    this.epoch += 1;
    this._m.clear();
    if (!this._s) {
      return;
    }
    try {
      if (typeof this._s.removeItem === "function") {
        this._s.removeItem(this._k);
      } else {
        this._s.setItem(this._k, "[]");
      }
      this._bs = false;
    } catch {
      this._bs = true;
    }
  }
}

interface QTask {
  e: number;
  r: () => Promise<void>;
  c: () => void;
}

/** Runs AMap quota requests serially with minimum spacing and cancellation epochs. */
export class SerialQuotaQueue {
  private readonly _mi: number;
  private readonly _q: QTask[] = [];
  private readonly _hk = new Set<() => void>();
  private _bz = false;
  private _lm: number | null = null;
  epoch = 0;

  constructor(minIntervalMs: number) {
    this._mi = Number.isFinite(minIntervalMs) ? Math.max(0, minIntervalMs) : 0;
  }

  enqueue(epoch: number, run: () => Promise<void>, cancel: () => void): void {
    this._q.push({ e: epoch, r: run, c: cancel });
    void this._drn();
  }

  private async _drn(): Promise<void> {
    if (this._bz) {
      return;
    }
    this._bz = true;
    try {
      while (this._q.length > 0) {
        const task = this._q.shift()!;
        if (task.e !== this.epoch) {
          task.c();
        } else {
          await task.r();
        }
      }
    } finally {
      this._bz = false;
      if (this._q.length > 0) {
        void this._drn();
      }
    }
  }

  async waitRateLimit(epoch: number): Promise<boolean> {
    while (this._lm !== null) {
      if (epoch !== this.epoch) {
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
    return epoch === this.epoch;
  }

  markInvoked(): void {
    this._lm = Date.now();
  }

  registerCancel(fn: () => void): void {
    this._hk.add(fn);
  }

  unregisterCancel(fn: () => void): void {
    this._hk.delete(fn);
  }

  clearPending(): void {
    this.epoch += 1;
    const pending = this._q.splice(0);
    const active = Array.from(this._hk);
    this._hk.clear();
    active.forEach((fn) => fn());
    pending.forEach((t) => t.c());
  }
}
