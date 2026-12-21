export const DEFAULT_DAILY_GEOCODER_CAP = 100;
export const MAX_DAILY_GEOCODER_CAP = 200;
export const GEOCODER_BUDGET_STORAGE_KEY = "ha-amap-card:geocoder-budget:v1";

const OVER_LIMIT_CODES = new Set(["10003", "10004"]);
const OVER_LIMIT_INFOS = new Set(["DAILY_QUERY_OVER_LIMIT", "ACCESS_TOO_FREQUENT"]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface GeocoderErrorInfo {
  infocode?: string | number;
  info?: string;
  message?: string;
}

export interface GeocoderDailyBudgetOptions {
  storage?: StorageLike | null;
  storageKey?: string;
  dailyCap?: number;
  defaultCap?: number;
  maxCap?: number;
  now?: () => Date;
}

export interface GeocoderBudgetStatus {
  date: string;
  count: number;
  cap: number;
  remaining: number;
  locked: boolean;
  lockReason: string | null;
}

interface StoredBudgetRecord {
  date: string;
  count: number;
  locked: boolean;
  lockReason: string | null;
}

export function clampGeocoderDailyCap(
  cap?: number,
  defaultCap = DEFAULT_DAILY_GEOCODER_CAP,
  maxCap = MAX_DAILY_GEOCODER_CAP,
): number {
  if (cap === undefined || typeof cap !== "number" || !Number.isFinite(cap)) {
    return defaultCap;
  }
  const floored = Math.floor(cap);
  if (floored < 0) {
    return 0;
  }
  if (floored > maxCap) {
    return maxCap;
  }
  return floored;
}

export function formatLocalCalendarDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Some WebView privacy modes cause an error when scripts read localStorage.
    return null;
  }
  return null;
}

function createEmptyRecord(date: string): StoredBudgetRecord {
  return {
    date,
    count: 0,
    locked: false,
    lockReason: null
  };
}

function parseStoredRecord(raw: string | null, today: string): { record: StoredBudgetRecord; rotated: boolean } {
  if (raw === null) {
    return { record: createEmptyRecord(today), rotated: false };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredBudgetRecord>;
    if (typeof parsed !== "object" || parsed === null || parsed.date !== today) {
      return { record: createEmptyRecord(today), rotated: true };
    }
    const count = typeof parsed.count === "number" && Number.isFinite(parsed.count) && parsed.count >= 0
      ? Math.floor(parsed.count)
      : 0;
    const locked = Boolean(parsed.locked);
    const lockReason = typeof parsed.lockReason === "string" ? parsed.lockReason : null;
    return {
      record: { date: today, count, locked, lockReason },
      rotated: false
    };
  } catch {
    return { record: createEmptyRecord(today), rotated: true };
  }
}

/**
 * Applies a local calendar-day request limit to client-side AMap Geocoder requests.
 */
export class GeocoderDailyBudget {
  private readonly _s: StorageLike | null;
  private readonly _k: string;
  private readonly _n: () => Date;
  private readonly _dc: number;
  private readonly _mc: number;
  private _c: number;
  private _mr: StoredBudgetRecord | null = null;

  constructor(options: GeocoderDailyBudgetOptions = {}) {
    this._s = options.storage === undefined ? resolveDefaultStorage() : options.storage;
    this._k = options.storageKey ?? GEOCODER_BUDGET_STORAGE_KEY;
    this._n = options.now ?? (() => new Date());
    this._dc = options.defaultCap ?? DEFAULT_DAILY_GEOCODER_CAP;
    this._mc = options.maxCap ?? MAX_DAILY_GEOCODER_CAP;
    this._c = clampGeocoderDailyCap(options.dailyCap, this._dc, this._mc);
  }

  private _td(): string {
    return formatLocalCalendarDate(this._n());
  }

  private _rd(): StoredBudgetRecord {
    const today = this._td();
    if (this._s !== null) {
      try {
        const raw = this._s.getItem(this._k);
        const { record, rotated } = parseStoredRecord(raw, today);
        if (rotated) {
          this._wr(record);
        }
        this._mr = record;
        return record;
      } catch {
        // Use in-memory state if browser storage access causes an error.
      }
    }

    if (this._mr === null || this._mr.date !== today) {
      this._mr = createEmptyRecord(today);
    }
    return this._mr;
  }

  private _wr(record: StoredBudgetRecord): void {
    this._mr = record;
    if (this._s !== null) {
      try {
        this._s.setItem(this._k, JSON.stringify(record));
      } catch {
        // Keep the in-memory record if storage quota is full.
      }
    }
  }

  setDailyCap(cap?: number): void {
    this._c = clampGeocoderDailyCap(cap, this._dc, this._mc);
  }

  getDailyCap(): number {
    return this._c;
  }

  canConsume(): boolean {
    const record = this._rd();
    return !record.locked && record.count < this._c;
  }

  consume(): boolean {
    const record = this._rd();
    if (record.locked || record.count >= this._c) {
      return false;
    }
    this._wr({ ...record, count: record.count + 1 });
    return true;
  }

  lockForToday(reason = "locked"): void {
    this._wr({ ...this._rd(), locked: true, lockReason: reason });
  }

  recordRemoteError(error?: GeocoderErrorInfo | string): boolean {
    const infocode = typeof error === "object" && error !== null && error.infocode !== undefined
      ? String(error.infocode)
      : null;
    const info = typeof error === "object" && error !== null ? error.info ?? null : null;
    const message = typeof error === "string"
      ? error
      : (typeof error === "object" && error !== null ? error.message ?? null : null);

    const shouldLock = (infocode !== null && OVER_LIMIT_CODES.has(infocode))
      || (info !== null && OVER_LIMIT_INFOS.has(info))
      || (message !== null && (
        message.includes("10003")
        || message.includes("10004")
        || message.includes("DAILY_QUERY_OVER_LIMIT")
        || message.includes("ACCESS_TOO_FREQUENT")
      ));

    if (!shouldLock) {
      return false;
    }

    this.lockForToday(infocode ?? info ?? "over_limit");
    return true;
  }

  getStatus(): GeocoderBudgetStatus {
    const record = this._rd();
    return {
      date: record.date,
      count: record.count,
      cap: this._c,
      remaining: Math.max(0, this._c - record.count),
      locked: record.locked,
      lockReason: record.lockReason
    };
  }

  reset(): void {
    this._mr = createEmptyRecord(this._td());
    if (this._s !== null) {
      try {
        if (typeof this._s.removeItem === "function") {
          this._s.removeItem(this._k);
        } else {
          this._s.setItem(this._k, JSON.stringify(this._mr));
        }
      } catch {
        // Ignore storage removal errors during reset.
      }
    }
  }
}
