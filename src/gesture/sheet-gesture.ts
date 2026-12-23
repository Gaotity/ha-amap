export const TOUCH_SLOP_PX = 4;
export const VELOCITY_WINDOW_MS = 100;
export const FLICK_VELOCITY_PX_S = 500;
export const PROJECTION_DECAY_S = 0.35;
export const RUBBER_BAND_FACTOR = 0.55;

export type SheetDetent = "collapsed" | "half" | "full";

export type GestureState =
  | "IDLE"
  | "PENDING"
  | "DRAGGING_SHEET"
  | "SCROLLING_CONTENT"
  | "YIELDED"
  | "SETTLING";

export interface PointerSample {
  y: number;
  t: number;
}

export type DetentOffsets = Record<SheetDetent, number>;

export interface LockDecisionInput {
  dx: number;
  dy: number;
  fromHandle: boolean;
  detent: SheetDetent;
  scrollTop: number;
}

export interface GestureStartParams {
  clientX: number;
  clientY: number;
  timeStamp: number;
  fromHandle: boolean;
  scrollTop: number;
  detent: SheetDetent;
  startOffset: number;
}

export interface GestureMoveParams {
  clientX: number;
  clientY: number;
  timeStamp: number;
  scrollTop?: number;
}

export interface GestureEndParams {
  timeStamp: number;
  cancelled?: boolean;
}

export interface GestureMoveResult {
  state: GestureState;
  justLockedToDrag: boolean;
  offset: number | null;
}

export interface GestureEndResult {
  state: GestureState;
  snapDetent: SheetDetent | null;
  velocity: number;
  wasTap: boolean;
}

/**
 * Computes pointer velocity in px/s from samples inside the latest time window.
 */
export function computeVelocity(
  samples: readonly PointerSample[],
  now?: number,
  windowMs: number = VELOCITY_WINDOW_MS,
): number {
  if (samples.length < 2) {
    return 0;
  }

  const effectiveNow = now ?? samples[samples.length - 1]!.t;
  const cutoff = effectiveNow - windowMs;
  const recent = samples
    .filter((sample) => sample.t >= cutoff && sample.t <= effectiveNow)
    .sort((a, b) => a.t - b.t);

  if (recent.length < 2) {
    return 0;
  }

  const first = recent[0]!;
  const last = recent[recent.length - 1]!;
  const dtMs = last.t - first.t;
  if (dtMs <= 0) {
    return 0;
  }

  return ((last.y - first.y) / dtMs) * 1000;
}

/**
 * Applies asymptotic resistance when drag movement passes a detent limit.
 */
export function rubberBandOffset(overshoot: number, dimension: number): number {
  if (overshoot === 0 || dimension <= 0) {
    return 0;
  }
  const sign = overshoot < 0 ? -1 : 1;
  const absOvershoot = Math.abs(overshoot);
  return sign * (1 - 1 / ((absOvershoot * RUBBER_BAND_FACTOR) / dimension + 1)) * dimension;
}

/**
 * Clamps a raw sheet offset inside bounds with rubber-band resistance outside bounds.
 */
export function applySheetBounds(
  rawOffset: number,
  minOffset: number,
  maxOffset: number,
  dimension: number,
): number {
  if (rawOffset < minOffset) {
    return minOffset + rubberBandOffset(rawOffset - minOffset, dimension);
  }
  if (rawOffset > maxOffset) {
    return maxOffset + rubberBandOffset(rawOffset - maxOffset, dimension);
  }
  return rawOffset;
}

/**
 * Selects the target detent from current offset, release velocity, and detent positions.
 */
export function projectSnap(
  y: number,
  velocity: number,
  detents: DetentOffsets,
): SheetDetent {
  const ordered: Array<{ detent: SheetDetent; y: number }> = (
    ["full", "half", "collapsed"] as const
  )
    .map((detent) => ({ detent, y: detents[detent] }))
    .sort((a, b) => a.y - b.y);

  if (Math.abs(velocity) > FLICK_VELOCITY_PX_S) {
    if (velocity < 0) {
      // Negative velocity moves the sheet upward toward smaller Y offsets.
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        const candidate = ordered[i]!;
        if (candidate.y < y) {
          return candidate.detent;
        }
      }
      return ordered[0]!.detent;
    }

    // Positive velocity moves the sheet downward toward larger Y offsets.
    for (let i = 0; i < ordered.length; i += 1) {
      const candidate = ordered[i]!;
      if (candidate.y > y) {
        return candidate.detent;
      }
    }
    return ordered[ordered.length - 1]!.detent;
  }

  const projectedY = y + velocity * PROJECTION_DECAY_S;
  let nearest = ordered[0]!;
  let minDistance = Math.abs(nearest.y - projectedY);

  for (let i = 1; i < ordered.length; i += 1) {
    const candidate = ordered[i]!;
    const distance = Math.abs(candidate.y - projectedY);
    if (distance < minDistance) {
      minDistance = distance;
      nearest = candidate;
    }
  }

  return nearest.detent;
}

/**
 * Evaluates the one-time lock decision when pointer movement exceeds TOUCH_SLOP_PX.
 */
export function evaluateLockDecision(
  input: LockDecisionInput,
): "PENDING" | "DRAGGING_SHEET" | "SCROLLING_CONTENT" | "YIELDED" {
  const absDx = Math.abs(input.dx);
  const absDy = Math.abs(input.dy);

  if (absDx <= TOUCH_SLOP_PX && absDy <= TOUCH_SLOP_PX) {
    return "PENDING";
  }

  if (input.fromHandle) {
    return "DRAGGING_SHEET";
  }

  if (absDx > absDy && absDx > TOUCH_SLOP_PX) {
    return "YIELDED";
  }

  if (input.detent !== "full" && input.dy < 0) {
    return "DRAGGING_SHEET";
  }

  if (input.scrollTop <= 0 && input.dy > 0) {
    return "DRAGGING_SHEET";
  }

  return "SCROLLING_CONTENT";
}

/**
 * Manages the bottom-sheet gesture state machine without changing mode during active scroll.
 */
export class SheetGestureMachine {
  private _s: GestureState = "IDLE";
  private _d: SheetDetent = "half";
  private _ds: DetentOffsets = { full: 12, half: 400, collapsed: 720 };
  private _dm = 800;
  private _co = 400;

  private _sx = 0;
  private _sy = 0;
  private _so = 400;
  private _st = 0;
  private _fh = false;
  private _sp: PointerSample[] = [];

  get state(): GestureState {
    return this._s;
  }

  get detent(): SheetDetent {
    return this._d;
  }

  get currentOffset(): number {
    return this._co;
  }

  get detents(): DetentOffsets {
    return this._ds;
  }

  setDetentLayout(detents: DetentOffsets, dimension: number): void {
    this._ds = { ...detents };
    this._dm = Math.max(1, dimension);
    if (this._s === "IDLE") {
      this._co = this._ds[this._d];
    }
  }

  syncDetent(detent: SheetDetent): void {
    this._d = detent;
    this._co = this._ds[detent];
  }

  start(params: GestureStartParams): GestureState {
    this._s = "PENDING";
    this._d = params.detent;
    this._sx = params.clientX;
    this._sy = params.clientY;
    this._so = params.startOffset;
    this._co = params.startOffset;
    this._st = params.scrollTop;
    this._fh = params.fromHandle;
    this._sp = [{ y: params.clientY, t: params.timeStamp }];
    return this._s;
  }

  move(params: GestureMoveParams): GestureMoveResult {
    if (this._s === "IDLE" || this._s === "SETTLING") {
      return { state: this._s, justLockedToDrag: false, offset: null };
    }

    const dx = params.clientX - this._sx;
    const dy = params.clientY - this._sy;

    if (this._s === "PENDING") {
      const decision = evaluateLockDecision({
        dx,
        dy,
        fromHandle: this._fh,
        detent: this._d,
        scrollTop: params.scrollTop ?? this._st,
      });

      if (decision === "PENDING") {
        return { state: "PENDING", justLockedToDrag: false, offset: null };
      }

      this._s = decision;

      if (decision === "DRAGGING_SHEET") {
        this._rs(params.clientY, params.timeStamp);
        this._co = applySheetBounds(
          this._so + dy,
          this._ds.full,
          this._ds.collapsed,
          this._dm,
        );
        return {
          state: "DRAGGING_SHEET",
          justLockedToDrag: true,
          offset: this._co,
        };
      }

      return { state: decision, justLockedToDrag: false, offset: null };
    }

    if (this._s === "DRAGGING_SHEET") {
      this._rs(params.clientY, params.timeStamp);
      this._co = applySheetBounds(
        this._so + dy,
        this._ds.full,
        this._ds.collapsed,
        this._dm,
      );
      return {
        state: "DRAGGING_SHEET",
        justLockedToDrag: false,
        offset: this._co,
      };
    }

    // Keep SCROLLING_CONTENT and YIELDED states locked until pointer release or cancel.
    return { state: this._s, justLockedToDrag: false, offset: null };
  }

  end(params: GestureEndParams): GestureEndResult {
    if (this._s === "IDLE" || this._s === "SETTLING") {
      return {
        state: this._s,
        snapDetent: null,
        velocity: 0,
        wasTap: false,
      };
    }

    if (this._s === "PENDING") {
      this._s = "IDLE";
      this._sp = [];
      return {
        state: "IDLE",
        snapDetent: null,
        velocity: 0,
        wasTap: !params.cancelled,
      };
    }

    if (this._s === "SCROLLING_CONTENT" || this._s === "YIELDED") {
      this._s = "IDLE";
      this._sp = [];
      return {
        state: "IDLE",
        snapDetent: null,
        velocity: 0,
        wasTap: false,
      };
    }

    const velocity = computeVelocity(this._sp, params.timeStamp);
    const snapDetent = projectSnap(this._co, velocity, this._ds);
    this._s = "SETTLING";
    this._d = snapDetent;
    this._co = this._ds[snapDetent];
    this._sp = [];

    return {
      state: "SETTLING",
      snapDetent,
      velocity,
      wasTap: false,
    };
  }

  finishSettle(): GestureState {
    if (this._s === "SETTLING") {
      this._s = "IDLE";
    }
    return this._s;
  }

  reset(): void {
    this._s = "IDLE";
    this._sp = [];
  }

  private _rs(y: number, t: number): void {
    this._sp.push({ y, t });
    const pruneBefore = t - VELOCITY_WINDOW_MS * 3;
    while (this._sp.length > 2 && this._sp[0]!.t < pruneBefore) {
      this._sp.shift();
    }
  }
}
