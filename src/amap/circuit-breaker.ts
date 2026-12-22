import { atom, type WritableAtom } from "nanostores";

export const MAX_MAP_INIT_PER_MINUTE = 10;
export const MAX_CONSECUTIVE_INIT_FAILURES = 3;
export const OVER_LIMIT_INFOCODE = "10003";
export const OVER_LIMIT_INFO = "DAILY_QUERY_OVER_LIMIT";
export const INIT_RATE_WINDOW_MS = 60_000;

export type CircuitBreakerState = "CLOSED" | "OPEN";
export type CircuitBreakerReason = "rate_limit" | "consecutive_failures" | "over_limit" | null;
export type InitTrigger = "mount" | "resize" | "visibility" | "online" | "retry" | "manual";

export interface MapInitErrorInfo {
  infocode?: string | number;
  info?: string;
  message?: string;
}

export interface MapInitCircuitBreakerOptions {
  now?: () => number;
  maxPerMinute?: number;
  maxConsecutiveFailures?: number;
  windowMs?: number;
}

export interface CircuitBreakerSnapshot {
  state: CircuitBreakerState;
  reason: CircuitBreakerReason;
  message: string | null;
  infocode: string | null;
  consecutiveFailures: number;
  attemptsInWindow: number;
  lastTrigger: InitTrigger | null;
}

function extractErrorDetails(error?: MapInitErrorInfo | string): {
  infocode: string | null;
  info: string | null;
  message: string | null;
} {
  if (typeof error === "string") {
    return { infocode: null, info: null, message: error };
  }
  if (error === undefined) {
    return { infocode: null, info: null, message: null };
  }
  const infocode = error.infocode !== undefined ? String(error.infocode) : null;
  const info = error.info ?? null;
  const message = error.message ?? null;
  return { infocode, info, message };
}

function isOverLimitError(infocode: string | null, info: string | null, message: string | null): boolean {
  if (infocode === OVER_LIMIT_INFOCODE || info === OVER_LIMIT_INFO) {
    return true;
  }
  if (message !== null && (message.includes(OVER_LIMIT_INFOCODE) || message.includes(OVER_LIMIT_INFO))) {
    return true;
  }
  return false;
}

/**
 * Stops automatic map initialization after error sequences, over-limit errors, or high request rates.
 */
export class MapInitCircuitBreaker {
  private readonly _n: () => number;
  private readonly _mp: number;
  private readonly _mf: number;
  private readonly _w: number;

  private _s: CircuitBreakerState = "CLOSED";
  private _r: CircuitBreakerReason = null;
  private _m: string | null = null;
  private _i: string | null = null;
  private _cf = 0;
  private _at: number[] = [];
  private _lt: InitTrigger | null = null;

  readonly store: WritableAtom<CircuitBreakerSnapshot>;

  constructor(options: MapInitCircuitBreakerOptions = {}) {
    this._n = options.now ?? (() => Date.now());
    this._mp = options.maxPerMinute ?? MAX_MAP_INIT_PER_MINUTE;
    this._mf = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_INIT_FAILURES;
    this._w = options.windowMs ?? INIT_RATE_WINDOW_MS;
    this.store = atom<CircuitBreakerSnapshot>(this._buildSnapshot());
  }

  private _buildSnapshot(): CircuitBreakerSnapshot {
    return {
      state: this._s,
      reason: this._r,
      message: this._m,
      infocode: this._i,
      consecutiveFailures: this._cf,
      attemptsInWindow: this._at.length,
      lastTrigger: this._lt
    };
  }

  private _syncStore(): void {
    this.store.set(this._buildSnapshot());
  }

  private _pr(currentMs: number): void {
    const cutoff = currentMs - this._w;
    this._at = this._at.filter((t) => t > cutoff);
  }

  private _tr(
    reason: Exclude<CircuitBreakerReason, null>,
    message: string,
    infocode: string | null = null
  ): void {
    this._s = "OPEN";
    this._r = reason;
    this._m = message;
    this._i = infocode;
    this._syncStore();
  }

  private _chk(trigger: InitTrigger, push: boolean): boolean {
    this._lt = trigger;
    if (this._s === "OPEN") {
      this._syncStore();
      return false;
    }
    const nowMs = this._n();
    this._pr(nowMs);
    if (this._at.length >= this._mp) {
      this._tr("rate_limit", `地图初始化频率过高（60 秒内已达 ${this._mp} 次上限），已暂停自动重试`);
      return false;
    }
    if (push) {
      this._at.push(nowMs);
    }
    this._syncStore();
    return true;
  }

  canAttemptInit(trigger: InitTrigger = "mount"): boolean {
    return this._chk(trigger, false);
  }

  recordAttempt(trigger: InitTrigger = "mount"): boolean {
    return this._chk(trigger, true);
  }

  recordSuccess(): void {
    this._cf = 0;
    this._syncStore();
  }

  recordFailure(error?: MapInitErrorInfo | string): CircuitBreakerState {
    this._cf += 1;
    const { infocode, info, message } = extractErrorDetails(error);
    if (isOverLimitError(infocode, info, message)) {
      this._tr("over_limit", "高德配额已超限（10003 / DAILY_QUERY_OVER_LIMIT），已暂停自动重试", OVER_LIMIT_INFOCODE);
      return this._s;
    }
    if (this._cf >= this._mf) {
      this._tr("consecutive_failures", message ?? `地图连续初始化失败 ${this._cf} 次，已暂停自动重试`, infocode);
    } else {
      this._syncStore();
    }
    return this._s;
  }

  // Only a manual user action puts the breaker back to CLOSED.
  manualReset(): void {
    this._s = "CLOSED";
    this._r = null;
    this._m = null;
    this._i = null;
    this._cf = 0;
    this._at = [];
    this._syncStore();
  }

  getState(): CircuitBreakerState {
    return this._s;
  }

  getSnapshot(): CircuitBreakerSnapshot {
    if (this._s === "CLOSED") {
      this._pr(this._n());
    }
    return this._buildSnapshot();
  }
}

export const mapInitCircuitBreaker = new MapInitCircuitBreaker();
