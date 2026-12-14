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
  private readonly now: () => number;
  private readonly maxPerMinute: number;
  private readonly maxConsecutiveFailures: number;
  private readonly windowMs: number;

  private state: CircuitBreakerState = "CLOSED";
  private reason: CircuitBreakerReason = null;
  private message: string | null = null;
  private infocode: string | null = null;
  private consecutiveFailures = 0;
  private attemptTimestamps: number[] = [];
  private lastTrigger: InitTrigger | null = null;

  constructor(options: MapInitCircuitBreakerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxPerMinute = options.maxPerMinute ?? MAX_MAP_INIT_PER_MINUTE;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_INIT_FAILURES;
    this.windowMs = options.windowMs ?? INIT_RATE_WINDOW_MS;
  }

  private pruneExpiredAttempts(currentMs: number): void {
    const cutoff = currentMs - this.windowMs;
    this.attemptTimestamps = this.attemptTimestamps.filter((timestamp) => timestamp > cutoff);
  }

  private tripOpen(
    reason: Exclude<CircuitBreakerReason, null>,
    message: string,
    infocode: string | null = null
  ): void {
    this.state = "OPEN";
    this.reason = reason;
    this.message = message;
    this.infocode = infocode;
  }

  canAttemptInit(trigger: InitTrigger = "mount"): boolean {
    this.lastTrigger = trigger;
    if (this.state === "OPEN") {
      return false;
    }

    const currentMs = this.now();
    this.pruneExpiredAttempts(currentMs);
    if (this.attemptTimestamps.length >= this.maxPerMinute) {
      this.tripOpen(
        "rate_limit",
        `地图初始化频率过高（60 秒内已达 ${this.maxPerMinute} 次上限），已暂停自动重试`
      );
      return false;
    }
    return true;
  }

  recordAttempt(trigger: InitTrigger = "mount"): boolean {
    this.lastTrigger = trigger;
    if (this.state === "OPEN") {
      return false;
    }

    const currentMs = this.now();
    this.pruneExpiredAttempts(currentMs);
    if (this.attemptTimestamps.length >= this.maxPerMinute) {
      this.tripOpen(
        "rate_limit",
        `地图初始化频率过高（60 秒内已达 ${this.maxPerMinute} 次上限），已暂停自动重试`
      );
      return false;
    }

    this.attemptTimestamps.push(currentMs);
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  recordFailure(error?: MapInitErrorInfo | string): CircuitBreakerState {
    this.consecutiveFailures += 1;
    const { infocode, info, message } = extractErrorDetails(error);

    if (isOverLimitError(infocode, info, message)) {
      this.tripOpen(
        "over_limit",
        "高德配额已超限（10003 / DAILY_QUERY_OVER_LIMIT），已暂停自动重试",
        OVER_LIMIT_INFOCODE
      );
      return this.state;
    }

    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.tripOpen(
        "consecutive_failures",
        message ?? `地图连续初始化失败 ${this.consecutiveFailures} 次，已暂停自动重试`,
        infocode
      );
    }

    return this.state;
  }

  // Only a manual user action puts the breaker back to CLOSED.
  manualReset(): void {
    this.state = "CLOSED";
    this.reason = null;
    this.message = null;
    this.infocode = null;
    this.consecutiveFailures = 0;
    this.attemptTimestamps = [];
  }

  getState(): CircuitBreakerState {
    return this.state;
  }

  getSnapshot(): CircuitBreakerSnapshot {
    if (this.state === "CLOSED") {
      this.pruneExpiredAttempts(this.now());
    }
    return {
      state: this.state,
      reason: this.reason,
      message: this.message,
      infocode: this.infocode,
      consecutiveFailures: this.consecutiveFailures,
      attemptsInWindow: this.attemptTimestamps.length,
      lastTrigger: this.lastTrigger
    };
  }
}

export const mapInitCircuitBreaker = new MapInitCircuitBreaker();
