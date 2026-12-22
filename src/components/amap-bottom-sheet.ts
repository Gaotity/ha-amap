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
    _ph: { state: true },
    _gs: { state: true },
    _ty: { state: true },
    _vh: { state: true },
  };

  static styles = css`
    :host {
      position: absolute;
      inset-inline: 0;
      bottom: 0;
      z-index: 2;
      pointer-events: none;
      display: block;
      box-sizing: border-box;
      color-scheme: dark;
    }

    :host([data-theme=light]) {
      color-scheme: light;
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
      scrollbar-width: thin;
      scrollbar-color: rgba(148, 163, 184, 0.26) transparent;
      max-height: calc(
        max(0px, var(--sheet-visible-height, 260px) - var(--amap-peek-height, 76px))
      );
    }

    .scroll-body::-webkit-scrollbar {
      width: 4px;
      height: 4px;
    }

    .scroll-body::-webkit-scrollbar-track {
      background: transparent;
    }

    .scroll-body::-webkit-scrollbar-thumb {
      background: rgba(148, 163, 184, 0.24);
      border-radius: 999px;
    }

    .scroll-body:hover::-webkit-scrollbar-thumb {
      background: rgba(148, 163, 184, 0.42);
    }

    .sheet.settling .scroll-body {
      transition: max-height 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
    }

    .sheet.dragging .scroll-body {
      transition: none;
    }
  `;

  detent: SheetDetent = "half";
  containerHeight = 0;

  private _ph = DEFAULT_PEEK_HEIGHT_PX;
  private _gs: GestureState = "IDLE";
  private _ty = 0;
  private _vh = 0;

  private readonly _mc = new SheetGestureMachine();
  private _po?: ResizeObserver;
  private _pid: number | null = null;
  private _sc = false;
  private _ut?: number;
  private _st?: number;
  private _tsx = 0;
  private _tsy = 0;
  private _tst = 0;
  private _pth = false;
  private _leh = -1;

  private get _se(): HTMLElement | null {
    return this.renderRoot.querySelector(".sheet");
  }

  private get _pe(): HTMLElement | null {
    return this.renderRoot.querySelector(".peek");
  }

  private get _sbe(): HTMLElement | null {
    return this.renderRoot.querySelector(".scroll-body");
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._slm();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._po?.disconnect();
    this._po = undefined;
    this._ct();
    this._dtl();
  }

  protected firstUpdated(): void {
    if (this._pe && typeof ResizeObserver !== "undefined") {
      this._po = new ResizeObserver((entries) => {
        const entry = entries[0];
        const measured = Math.round(entry?.contentRect.height ?? this._pe?.offsetHeight ?? 0);
        if (measured > 0 && measured !== this._ph) {
          this._ph = measured;
          this._slm();
        }
      });
      this._po.observe(this._pe);
    }

    this._atl();
    this._slm();
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("containerHeight") || changed.has("detent")) {
      if (changed.has("detent") && this._mc.state === "IDLE") {
        this._mc.syncDetent(this.detent);
      }
      this._slm();
    }
  }

  /**
   * Moves the sheet programmatically to a target detent.
   */
  snapTo(target: SheetDetent, animate = true): void {
    const previousOffset = this._ty;
    this.detent = target;
    this._mc.syncDetent(target);
    const { offsets, fullVisible } = this._met();
    const nextOffset = offsets[target];

    this._setOff(nextOffset, fullVisible);
    if (animate && Math.abs(previousOffset - nextOffset) >= 0.5) {
      this._gs = "SETTLING";
      this._ssf();
    } else {
      this._gs = "IDLE";
    }

    this._ehc();
  }

  private _setOff(offset: number, fullVisible: number): void {
    this._ty = offset;
    this._vh = Math.max(0, fullVisible - offset);
  }

  private _clrSt(): void {
    if (this._st !== undefined) {
      window.clearTimeout(this._st);
      this._st = undefined;
    }
  }

  private _atl(): void {
    const sheet = this._se;
    if (!sheet) {
      return;
    }
    sheet.addEventListener("touchstart", this._ts, { passive: true });
    sheet.addEventListener("touchmove", this._tm, { passive: false });
    sheet.addEventListener("click", this._cc, { capture: true });
  }

  private _dtl(): void {
    const sheet = this._se;
    if (!sheet) {
      return;
    }
    sheet.removeEventListener("touchstart", this._ts);
    sheet.removeEventListener("touchmove", this._tm);
    sheet.removeEventListener("click", this._cc, { capture: true });
  }

  private _ct(): void {
    this._clrSt();
    if (this._ut !== undefined) {
      window.clearTimeout(this._ut);
      this._ut = undefined;
    }
  }

  private _sbPx(): number {
    const host = (this.getRootNode() as ShadowRoot | undefined)?.host as HTMLElement | undefined;
    return host && typeof getComputedStyle === "function"
      ? Math.max(0, Math.round(parseFloat(getComputedStyle(host).paddingBottom) || 0))
      : 0;
  }

  private _met(): {
    collapsedVisible: number;
    halfVisible: number;
    fullVisible: number;
    offsets: DetentOffsets;
    dimension: number;
  } {
    const height = this.containerHeight > 0 ? this.containerHeight : this.parentElement?.clientHeight || 600;
    const sb = this._sbPx();
    const collapsedVisible = Math.min(this._ph + sb, Math.max(48, height - FULL_TOP_GAP_PX));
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

  private _slm(): void {
    const { offsets, fullVisible, dimension } = this._met();
    this._mc.setDetentLayout(offsets, dimension);
    if (this._mc.state === "IDLE" || this._mc.state === "SETTLING") {
      this._setOff(offsets[this.detent], fullVisible);
    }
    this._ehc();
  }

  private _ehc(): void {
    const { collapsedVisible, halfVisible, fullVisible } = this._met();
    const sheetVisibleHeight = Math.round(
      this._vh > 0 ? this._vh : halfVisible,
    );
    if (sheetVisibleHeight === this._leh) {
      return;
    }
    this._leh = sheetVisibleHeight;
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

  private _esc(nextDetent: SheetDetent): void {
    this.dispatchEvent(
      new CustomEvent<SheetSnapChangeDetail>("sheet-snap-change", {
        detail: { detent: nextDetent },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _fh(event: Event): boolean {
    const peek = this._pe;
    if (!peek) {
      return false;
    }
    return event.composedPath().includes(peek);
  }

  private _ts = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0]!;
    this._pth = this._fh(event);
    this._tsx = touch.clientX;
    this._tsy = touch.clientY;
    this._tst = this._sbe?.scrollTop ?? 0;
  };

  private _tm = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      return;
    }
    const state = this._mc.state;
    if (state === "DRAGGING_SHEET") {
      if (event.cancelable) {
        event.preventDefault();
      }
      return;
    }
    if (state === "PENDING") {
      const touch = event.touches[0]!;
      const decision = evaluateLockDecision({
        dx: touch.clientX - this._tsx,
        dy: touch.clientY - this._tsy,
        fromHandle: this._pth,
        detent: this.detent,
        scrollTop: this._sbe?.scrollTop ?? this._tst,
      });
      if (decision === "DRAGGING_SHEET" && event.cancelable) {
        event.preventDefault();
      }
    }
  };

  private _cc = (event: Event): void => {
    if (!this._sc) {
      return;
    }
    this._sc = false;
    event.preventDefault();
    event.stopPropagation();
  };

  private _pd(event: PointerEvent): void {
    if (!event.isPrimary) {
      return;
    }
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    if (this._st !== undefined) {
      this._clrSt();
      this._mc.finishSettle();
    }

    const fromHandle = this._fh(event);
    const { offsets, dimension } = this._met();
    this._mc.setDetentLayout(offsets, dimension);
    this._pid = event.pointerId;
    this._sc = false;

    this._mc.start({
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
      fromHandle,
      scrollTop: this._sbe?.scrollTop ?? 0,
      detent: this.detent,
      startOffset: this._ty,
    });
    this._gs = this._mc.state;
  }

  private _pm(event: PointerEvent): void {
    if (this._pid !== event.pointerId) {
      return;
    }
    const result = this._mc.move({
      clientX: event.clientX,
      clientY: event.clientY,
      timeStamp: event.timeStamp,
      scrollTop: this._sbe?.scrollTop ?? 0,
    });
    this._gs = result.state;

    if (result.justLockedToDrag) {
      this._sc = true;
      try {
        this._se?.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture errors in synthetic pointer tests.
      }
    }

    if (result.state === "DRAGGING_SHEET" && result.offset !== null) {
      const { fullVisible } = this._met();
      this._setOff(result.offset, fullVisible);
      this._ehc();
    }
  }

  private _ped(event: PointerEvent, cancelled: boolean): void {
    if (this._pid !== event.pointerId) {
      return;
    }
    this._pid = null;

    try {
      if (this._se?.hasPointerCapture(event.pointerId)) {
        this._se.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore pointer release errors when capture is not active.
    }

    const beforeOffset = this._ty;
    const result = this._mc.end({
      timeStamp: event.timeStamp,
      cancelled,
    });

    if (this._sc) {
      if (this._ut !== undefined) {
        window.clearTimeout(this._ut);
      }
      this._ut = window.setTimeout(() => {
        this._sc = false;
        this._ut = undefined;
      }, 80);
    }

    if (result.state === "SETTLING" && result.snapDetent) {
      const previousDetent = this.detent;
      const nextDetent = result.snapDetent;
      const { offsets, fullVisible } = this._met();
      const targetOffset = offsets[nextDetent];

      this.detent = nextDetent;
      this._setOff(targetOffset, fullVisible);
      this._ehc();

      if (nextDetent !== previousDetent) {
        this._esc(nextDetent);
      }

      if (Math.abs(beforeOffset - targetOffset) < 0.5) {
        this._mc.finishSettle();
        this._gs = "IDLE";
      } else {
        this._gs = "SETTLING";
        this._ssf();
      }
      return;
    }

    this._gs = result.state;
  }

  private _ssf(): void {
    this._clrSt();
    this._st = window.setTimeout(() => {
      this._st = undefined;
      this._mc.finishSettle();
      this._gs = this._mc.state;
    }, SETTLE_FALLBACK_MS);
  }

  private _te(event: TransitionEvent): void {
    if (event.target !== this._se || event.propertyName !== "transform") {
      return;
    }
    this._clrSt();
    this._mc.finishSettle();
    this._gs = this._mc.state;
  }

  private _gc(): void {
    if (this._sc) {
      return;
    }
    const next: SheetDetent =
      this.detent === "collapsed" ? "half" : this.detent === "half" ? "full" : "half";
    this.snapTo(next, true);
    this._esc(next);
  }

  protected render() {
    const { fullVisible } = this._met();
    const sb = this._sbPx();
    const bodyAlpha = Math.max(0, Math.min(1, (this._vh - this._ph - sb) / 24));
    const isDragging = this._gs === "DRAGGING_SHEET";
    const isSettling = this._gs === "SETTLING";
    const sheetClasses = [
      "sheet",
      isDragging ? "dragging" : "",
      isSettling ? "settling" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const sheetStyle = [
      `height: ${fullVisible}px`,
      `transform: translate3d(0, ${this._ty}px, 0)`,
      `--amap-peek-height: ${this._ph}px`,
      `--sheet-visible-height: ${Math.max(0, Math.round(this._vh))}px`,
    ].join("; ");

    return html`
      <section
        class=${sheetClasses}
        style=${sheetStyle}
        data-gesture-state=${this._gs}
        data-detent=${this.detent}
        @pointerdown=${this._pd}
        @pointermove=${this._pm}
        @pointerup=${(event: PointerEvent) => this._ped(event, false)}
        @pointercancel=${(event: PointerEvent) => this._ped(event, true)}
        @transitionend=${this._te}
      >
        <div class="peek">
          <div class="grabber-row">
            <button
              type="button"
              class="grabber-btn"
              aria-label="调整抽屉高度"
              @click=${this._gc}
            >
              <span class="grabber-pill"></span>
            </button>
          </div>
          <slot name="peek"></slot>
        </div>
        <div
          class="scroll-body"
          style=${bodyAlpha < 0.999 ? `opacity:${bodyAlpha.toFixed(3)}${bodyAlpha < 0.05 ? ";pointer-events:none" : ""}` : ""}
        >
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
