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

export function clampGeocoderDailyCap(cap?: number): number {
  if (cap === undefined || typeof cap !== "number" || !Number.isFinite(cap)) {
    return DEFAULT_DAILY_GEOCODER_CAP;
  }
  const floored = Math.floor(cap);
  if (floored < 0) {
    return 0;
  }
  if (floored > MAX_DAILY_GEOCODER_CAP) {
    return MAX_DAILY_GEOCODER_CAP;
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
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly now: () => Date;
  private cap: number;
  private memoryRecord: StoredBudgetRecord | null = null;

  constructor(options: GeocoderDailyBudgetOptions = {}) {
    this.storage = options.storage === undefined ? resolveDefaultStorage() : options.storage;
    this.storageKey = options.storageKey ?? GEOCODER_BUDGET_STORAGE_KEY;
    this.now = options.now ?? (() => new Date());
    this.cap = clampGeocoderDailyCap(options.dailyCap);
  }

  private getToday(): string {
    return formatLocalCalendarDate(this.now());
  }

  private readRecord(): StoredBudgetRecord {
    const today = this.getToday();
    if (this.storage !== null) {
      try {
        const raw = this.storage.getItem(this.storageKey);
        const { record, rotated } = parseStoredRecord(raw, today);
        if (rotated) {
          this.writeRecord(record);
        }
        this.memoryRecord = record;
        return record;
      } catch {
        // Use in-memory state if browser storage access causes an error.
      }
    }

    if (this.memoryRecord === null || this.memoryRecord.date !== today) {
      this.memoryRecord = createEmptyRecord(today);
    }
    return this.memoryRecord;
  }

  private writeRecord(record: StoredBudgetRecord): void {
    this.memoryRecord = record;
    if (this.storage !== null) {
      try {
        this.storage.setItem(this.storageKey, JSON.stringify(record));
      } catch {
        // Keep the in-memory record if storage quota is full.
      }
    }
  }

  setDailyCap(cap?: number): void {
    this.cap = clampGeocoderDailyCap(cap);
  }

  getDailyCap(): number {
    return this.cap;
  }

  canConsume(): boolean {
    const record = this.readRecord();
    return !record.locked && record.count < this.cap;
  }

  consume(): boolean {
    const record = this.readRecord();
    if (record.locked || record.count >= this.cap) {
      return false;
    }
    const next: StoredBudgetRecord = {
      ...record,
      count: record.count + 1
    };
    this.writeRecord(next);
    return true;
  }

  lockForToday(reason = "locked"): void {
    const record = this.readRecord();
    this.writeRecord({
      ...record,
      locked: true,
      lockReason: reason
    });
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

    const reason = infocode ?? info ?? "over_limit";
    this.lockForToday(reason);
    return true;
  }

  getStatus(): GeocoderBudgetStatus {
    const record = this.readRecord();
    return {
      date: record.date,
      count: record.count,
      cap: this.cap,
      remaining: Math.max(0, this.cap - record.count),
      locked: record.locked,
      lockReason: record.lockReason
    };
  }

  reset(): void {
    const today = this.getToday();
    this.memoryRecord = createEmptyRecord(today);
    if (this.storage !== null) {
      try {
        if (typeof this.storage.removeItem === "function") {
          this.storage.removeItem(this.storageKey);
        } else {
          this.storage.setItem(this.storageKey, JSON.stringify(this.memoryRecord));
        }
      } catch {
        // Ignore storage removal errors during reset.
      }
    }
  }
}
