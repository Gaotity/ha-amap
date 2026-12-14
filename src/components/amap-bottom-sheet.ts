import { LitElement, css, html } from "lit";
import {
  SheetGestureMachine,
  evaluateLockDecision,
  type DetentOffsets,
  type GestureState,
  type SheetDetent,
} from "../gesture/sheet-gesture";

const DEFAULT_PEEK_HEIGHT_PX = 76;
const FULL_TOP_GAP_PX = 12;
const SETTLE_FALLBACK_MS = 340;

export interface SheetHeightChangeDetail {
  sheetVisibleHeight: number;
  height: number;
  halfHeight: number;
  collapsedHeight: number;
  fullHeight: number;
  detent: SheetDetent;
}

export interface SheetSnapChangeDetail {
  detent: SheetDetent;
}

export class AmapBottomSheet extends LitElement {
  static properties = {
    detent: { type: String, reflect: true, attribute: "data-detent" },
    containerHeight: { type: Number },
    _peekHeight: { state: true },
    _gestureState: { state: true },
    _translateY: { state: true },
    _visibleHeight: { state: true },
  };

  static styles = css`
    :host {
      position: absolute;
      inset-inline: 0;
      bottom: calc(-1 * var(--panel-bleed-bottom, 0px));
      z-index: 2;
      pointer-events: none;
      display: block;
      box-sizing: border-box;
    }

    .sheet {
      position: relative;
      width: 100%;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      background: var(--ha-card-background, var(--card-background-color, #1c1c1c));
      color: var(--primary-text-color, #e1e1e1);
      border-radius: 20px 20px 0 0;
      box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.28);
      border-top: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08));
      padding-bottom: var(--panel-bleed-bottom, 0px);
      pointer-events: auto;
      will-change: transform;
      overflow: hidden;
    }

    .sheet.settling {
      transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .sheet.dragging {
      transition: none;
    }

    .peek {
      flex: 0 0 auto;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
    }

    .grabber-row {
      display: flex;
      justify-content: center;
      padding: 8px 16px 4px;
    }

    .grabber-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 56px;
      height: 16px;
      padding: 0;
      border: 0;
      background: transparent;
      cursor: grab;
      touch-action: none;
    }

    .grabber-btn:active {
      cursor: grabbing;
    }

    .grabber-pill {
      width: 40px;
      height: 4px;
      border-radius: 999px;
      background: var(--secondary-text-color, rgba(255, 255, 255, 0.38));
      opacity: 0.65;
    }

    .scroll-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overflow-x: hidden;
      touch-action: pan-y;
      overscroll-behavior-y: contain;
      -webkit-overflow-scrolling: touch;
      max-height: calc(
        max(0px, var(--sheet-visible-height, 260px) - var(--amap-peek-height, 76px))
      );
    }

    .sheet.settling .scroll-body {
      transition: max-height 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .sheet.dragging .scroll-body {
      transition: none;
    }
  `;

  detent: SheetDetent = "half";
  containerHeight = 0;

  private _peekHeight = DEFAULT_PEEK_HEIGHT_PX;
  private _gestureState: GestureState = "IDLE";
  private _translateY = 0;
  private _visibleHeight = 0;

  private readonly _machine = new SheetGestureMachine();
  private _peekObserver?: ResizeObserver;
  private _activePointerId: number | null = null;
  private _suppressNextClick = false;
  private _suppressTimer?: number;
  private _settleTimer?: number;
  private _touchStartX = 0;
  private _touchStartY = 0;
  private _touchStartScrollTop = 0;
  private _pendingTouchFromHandle = false;
  private _lastEmittedHeight = -1;

  private get _sheetEl(): HTMLElement | null {
    return this.renderRoot.querySelector(".sheet");
  }

  private get _peekEl(): HTMLElement | null {
    return this.renderRoot.querySelector(".peek");
  }

  private get _scrollBodyEl(): HTMLElement | null {
    return this.renderRoot.querySelector(".scroll-body");
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._syncLayoutMetrics();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._peekObserver?.disconnect();
    this._peekObserver = undefined;
    this._clearTimers();
    this._detachTouchListeners();
  }

  protected firstUpdated(): void {
    if (this._peekEl && typeof ResizeObserver !== "undefined") {
      this._peekObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        const measured = Math.round(entry?.contentRect.height ?? this._peekEl?.offsetHeight ?? 0);
        if (measured > 0 && measured !== this._peekHeight) {
          this._peekHeight = measured;
          this._syncLayoutMetrics();
        }
      });
      this._peekObserver.observe(this._peekEl);
    }

    this._attachTouchListeners();
    this._syncLayoutMetrics();
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("containerHeight") || changed.has("detent")) {
      if (changed.has("detent") && this._machine.state === "IDLE") {
        this._machine.syncDetent(this.detent);
      }
      this._syncLayoutMetrics();
    }
  }

  /**
   * Moves the sheet programmatically to a target detent.
   */
  snapTo(target: SheetDetent, animate = true): void {
    const previousOffset = this._translateY;
    this.detent = target;
    this._machine.syncDetent(target);
    const { offsets, fullVisible } = this._computeMetrics();
    const nextOffset = offsets[target];

    if (animate && Math.abs(previousOffset - nextOffset) >= 0.5) {
      this._gestureState = "SETTLING";
      this._translateY = nextOffset;
      this._visibleHeight = Math.max(0, fullVisible - nextOffset);
      this._scheduleSettleFinish();
    } else {
      this._gestureState = "IDLE";
      this._translateY = nextOffset;
      this._visibleHeight = Math.max(0, fullVisible - nextOffset);
    }

    this._emitHeightChange();
  }

  private _attachTouchListeners(): void {
    const sheet = this._sheetEl;
    if (!sheet) {
      return;
    }
    sheet.addEventListener("touchstart", this._onTouchStart, { passive: true });
    sheet.addEventListener("touchmove", this._onTouchMove, { passive: false });
    sheet.addEventListener("click", this._onClickCapture, { capture: true });
  }

  private _detachTouchListeners(): void {
    const sheet = this._sheetEl;
    if (!sheet) {
      return;
    }
    sheet.removeEventListener("touchstart", this._onTouchStart);
    sheet.removeEventListener("touchmove", this._onTouchMove);
    sheet.removeEventListener("click", this._onClickCapture, { capture: true });
  }

  private _clearTimers(): void {
    if (this._settleTimer !== undefined) {
      window.clearTimeout(this._settleTimer);
      this._settleTimer = undefined;
    }
    if (this._suppressTimer !== undefined) {
      window.clearTimeout(this._suppressTimer);
      this._suppressTimer = undefined;
    }
  }

  private _computeMetrics(): {
    collapsedVisible: number;
    halfVisible: number;
    fullVisible: number;
    offsets: DetentOffsets;
    dimension: number;
  } {
    const height = this.containerHeight > 0 ? this.containerHeight : this.parentElement?.clientHeight || 600;
    const collapsedVisible = Math.min(this._peekHeight, Math.max(48, height - FULL_TOP_GAP_PX));
    const halfVisible = Math.max(collapsedVisible, Math.round(height * 0.5));
    const fullVisible = Math.max(halfVisible, height - FULL_TOP_GAP_PX);

    // Offset 0 places the top of the sheet at fullVisible above the card bottom.
    const offsets: DetentOffsets = {
      full: 0,
      half: fullVisible - halfVisible,
      collapsed: fullVisible - collapsedVisible,
    };

    return {
      collapsedVisible,
      halfVisible,
      fullVisible,
      offsets,
      dimension: height,
    };
  }

  private _syncLayoutMetrics(): void {
    const { offsets, fullVisible, dimension } = this._computeMetrics();
    this._machine.setDetentLayout(offsets, dimension);
    if (this._machine.state === "IDLE" || this._machine.state === "SETTLING") {
      this._translateY = offsets[this.detent];
      this._visibleHeight = Math.max(0, fullVisible - this._translateY);
    }
    this._emitHeightChange();
  }

  private _emitHeightChange(): void {
    const { collapsedVisible, halfVisible, fullVisible } = this._computeMetrics();
    const sheetVisibleHeight = Math.round(
      this._visibleHeight > 0 ? this._visibleHeight : halfVisible,
    );
    if (sheetVisibleHeight === this._lastEmittedHeight) {
      return;
    }
    this._lastEmittedHeight = sheetVisibleHeight;
    this.dispatchEvent(
      new CustomEvent<SheetHeightChangeDetail>("sheet-height-change", {
        detail: {
          sheetVisibleHeight,
          height: sheetVisibleHeight,
          halfHeight: halfVisible,
          collapsedHeight: collapsedVisible,
          fullHeight: fullVisible,
          detent: this.detent,
        },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _emitSnapChange(nextDetent: SheetDetent): void {
    this.dispatchEvent(
      new CustomEvent<SheetSnapChangeDetail>("sheet-snap-change", {
        detail: { detent: nextDetent },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _isFromHandle(event: Event): boolean {
    const peek = this._peekEl;
    if (!peek) {
      return false;
    }
    return event.composedPath().includes(peek);
  }

  private _onTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0]!;
    this._pendingTouchFromHandle = this._isFromHandle(event);
    this._touchStartX = touch.clientX;
    this._touchStartY = touch.clientY;
    this._touchStartScrollTop = this._scrollBodyEl?.scrollTop ?? 0;
  };

  private _onTouchMove = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const state = this._machine.state;
    if (state === "DRAGGING_SHEET") {
      if (event.cancelable) {
        event.preventDefault();
      }
      return;
    }
    if (state === "PENDING") {
      const touch = event.touches[0]!;
      const decision = evaluateLockDecision({
        dx: touch.clientX - this._touchStartX,
        dy: touch.clientY - this._touchStartY,
        fromHandle: this._pendingTouchFromHandle,
        detent: this.detent,
        scrollTop: this._scrollBodyEl?.scrollTop ?? this._touchStartScrollTop,
      });
      if (decision === "DRAGGING_SHEET" && event.cancelable) {
        event.preventDefault();
      }
    }
  };

  private _onClickCapture = (event: Event): void => {
    if (!this._suppressNextClick) {
      return;
    }
    this._suppressNextClick = false;
    event.preventDefault();
    event.stopPropagation();
  };

  private _onPointerDown(event: PointerEvent): void {
    if (!event.isPrimary) {
      return;
    }
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    if (this._settleTimer !== undefined) {
      window.clearTimeout(this._settleTimer);
      this._settleTimer = undefined;
      this._machine.finishSettle();
    }

    const fromHandle = this._isFromHandle(event);
    const { offsets, dimension } = this._computeMetrics();
    this._machine.setDetentLayout(offsets, dimension);
    this._activePointerId = event.pointerId;
    this._suppressNextClick = false;

    this._machine.start({
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
      fromHandle,
      scrollTop: this._scrollBodyEl?.scrollTop ?? 0,
      detent: this.detent,
      startOffset: this._translateY,
    });
    this._gestureState = this._machine.state;
  }

  private _onPointerMove(event: PointerEvent): void {
    if (this._activePointerId !== event.pointerId) {
      return;
    }
    const result = this._machine.move({
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
      scrollTop: this._scrollBodyEl?.scrollTop ?? 0,
    });
    this._gestureState = result.state;

    if (result.justLockedToDrag) {
      this._suppressNextClick = true;
      try {
        this._sheetEl?.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture errors in synthetic pointer tests.
      }
    }

    if (result.state === "DRAGGING_SHEET" && result.offset !== null) {
      const { fullVisible } = this._computeMetrics();
      this._translateY = result.offset;
      this._visibleHeight = Math.max(0, fullVisible - result.offset);
      this._emitHeightChange();
    }
  }

  private _onPointerEnd(event: PointerEvent, cancelled: boolean): void {
    if (this._activePointerId !== event.pointerId) {
      return;
    }
    this._activePointerId = null;

    try {
      if (this._sheetEl?.hasPointerCapture(event.pointerId)) {
        this._sheetEl.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore pointer release errors when capture is not active.
    }

    const beforeOffset = this._translateY;
    const result = this._machine.end({
      timeStamp: event.timeStamp,
      cancelled,
    });

    if (this._suppressNextClick) {
      if (this._suppressTimer !== undefined) {
        window.clearTimeout(this._suppressTimer);
      }
      this._suppressTimer = window.setTimeout(() => {
        this._suppressNextClick = false;
        this._suppressTimer = undefined;
      }, 80);
    }

    if (result.state === "SETTLING" && result.snapDetent) {
      const previousDetent = this.detent;
      const nextDetent = result.snapDetent;
      const { offsets, fullVisible } = this._computeMetrics();
      const targetOffset = offsets[nextDetent];

      this.detent = nextDetent;
      this._translateY = targetOffset;
      this._visibleHeight = Math.max(0, fullVisible - targetOffset);
      this._emitHeightChange();

      if (nextDetent !== previousDetent) {
        this._emitSnapChange(nextDetent);
      }

      if (Math.abs(beforeOffset - targetOffset) < 0.5) {
        this._machine.finishSettle();
        this._gestureState = "IDLE";
      } else {
        this._gestureState = "SETTLING";
        this._scheduleSettleFinish();
      }
      return;
    }

    this._gestureState = result.state;
  }

  private _scheduleSettleFinish(): void {
    if (this._settleTimer !== undefined) {
      window.clearTimeout(this._settleTimer);
    }
    this._settleTimer = window.setTimeout(() => {
      this._settleTimer = undefined;
      this._machine.finishSettle();
      this._gestureState = this._machine.state;
    }, SETTLE_FALLBACK_MS);
  }

  private _onTransitionEnd(event: TransitionEvent): void {
    if (event.target !== this._sheetEl || event.propertyName !== "transform") {
      return;
    }
    if (this._settleTimer !== undefined) {
      window.clearTimeout(this._settleTimer);
      this._settleTimer = undefined;
    }
    this._machine.finishSettle();
    this._gestureState = this._machine.state;
  }

  private _onGrabberClick(): void {
    if (this._suppressNextClick) {
      return;
    }
    const next: SheetDetent =
      this.detent === "collapsed" ? "half" : this.detent === "half" ? "full" : "half";
    this.snapTo(next, true);
    this._emitSnapChange(next);
  }

  protected render() {
    const { fullVisible } = this._computeMetrics();
    const isDragging = this._gestureState === "DRAGGING_SHEET";
    const isSettling = this._gestureState === "SETTLING";
    const sheetClasses = [
      "sheet",
      isDragging ? "dragging" : "",
      isSettling ? "settling" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const sheetStyle = [
      `height: calc(${fullVisible}px + var(--panel-bleed-bottom, 0px))`,
      `transform: translate3d(0, ${this._translateY}px, 0)`,
      `--amap-peek-height: ${this._peekHeight}px`,
      `--sheet-visible-height: ${Math.max(0, Math.round(this._visibleHeight))}px`,
    ].join("; ");

    return html`
      <section
        class=${sheetClasses}
        style=${sheetStyle}
        data-gesture-state=${this._gestureState}
        data-detent=${this.detent}
        @pointerdown=${this._onPointerDown}
        @pointermove=${this._onPointerMove}
        @pointerup=${(event: PointerEvent) => this._onPointerEnd(event, false)}
        @pointercancel=${(event: PointerEvent) => this._onPointerEnd(event, true)}
        @transitionend=${this._onTransitionEnd}
      >
        <div class="peek">
          <div class="grabber-row">
            <button
              type="button"
              class="grabber-btn"
              aria-label="调整抽屉高度"
              @click=${this._onGrabberClick}
            >
              <span class="grabber-pill"></span>
            </button>
          </div>
          <slot name="peek"></slot>
        </div>
        <div class="scroll-body">
          <slot></slot>
        </div>
      </section>
    `;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("amap-bottom-sheet")) {
  customElements.define("amap-bottom-sheet", AmapBottomSheet);
}

declare global {
  interface HTMLElementTagNameMap {
    "amap-bottom-sheet": AmapBottomSheet;
  }
}
