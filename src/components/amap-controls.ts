import { LitElement, css, html, nothing } from "lit";
import { renderCardIcon } from "../icons";
import type { LayerVisibility, ViewMode } from "../types/config";

export interface LayersChangeDetail {
  layers: LayerVisibility;
}

export interface ViewModeChangeDetail {
  viewMode: ViewMode;
}

export class AmapControls extends LitElement {
  static properties = {
    darkMode: { type: Boolean },
    deviceTier: { type: String, reflect: true, attribute: "data-tier" },
    clusterEnabled: { type: Boolean },
    layers: { type: Object },
    viewMode: { type: String },
    _lo: { state: true },
  };

  static styles = css`
    :host {
      position: absolute;
      top: 12px;
      inset-inline-end: 12px;
      z-index: 3;
      pointer-events: auto;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      font-family: inherit;
      --b: var(--ha-card-background, var(--card-background-color, #1c1c1c));
      --f: var(--primary-text-color, #e1e1e1);
      --r: var(--divider-color, rgba(255, 255, 255, 0.12));
      --h: 0 2px 10px rgba(0, 0, 0, 0.28);
    }

    :host([data-theme="light"]) {
      --b: var(--ha-card-background, var(--card-background-color, #ffffff));
      --f: var(--primary-text-color, #212121);
      --r: var(--divider-color, rgba(0, 0, 0, 0.1));
      --h: 0 2px 10px rgba(0, 0, 0, 0.14);
    }

    .stack {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .group {
      display: flex;
      flex-direction: column;
      border-radius: 10px;
      overflow: hidden;
      background: var(--b);
      border: 1px solid var(--r);
      box-shadow: var(--h);
    }

    .ctrl-btn {
      width: 36px;
      height: 36px;
      padding: 0;
      border: 0;
      margin: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      color: var(--f);
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;
    }

    .ctrl-btn:hover {
      background: rgba(127, 127, 127, 0.16);
    }

    .ctrl-btn:active {
      background: rgba(127, 127, 127, 0.28);
    }

    .ctrl-btn.active {
      color: var(--primary-color, #03a9f4);
    }

    .divider {
      height: 1px;
      width: 100%;
      background: var(--r);
    }

    .layers-anchor {
      position: relative;
      display: flex;
      align-items: center;
    }

    .popover {
      position: absolute;
      top: 0;
      inset-inline-end: 44px;
      min-width: 132px;
      padding: 6px;
      border-radius: 12px;
      background: var(--b);
      border: 1px solid var(--r);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.34);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .layer-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 10px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--f);
      font-size: 13px;
      line-height: 1.2;
      white-space: nowrap;
      cursor: pointer;
      text-align: start;
    }

    .layer-item:hover {
      background: rgba(127, 127, 127, 0.14);
    }

    .layer-item.active {
      background: rgba(3, 169, 244, 0.18);
      color: var(--primary-color, #03a9f4);
      font-weight: 600;
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: currentColor;
      opacity: 0.25;
      flex-shrink: 0;
    }

    .layer-item.active .dot {
      opacity: 1;
    }

    :host([data-tier="mobile"]) .ctrl-btn,
    :host([data-tier="tablet"]) .ctrl-btn {
      width: 40px;
      height: 40px;
    }

    :host([data-tier="mobile"]) .popover,
    :host([data-tier="tablet"]) .popover {
      inset-inline-end: 48px;
    }

    :host([data-tier="mobile"]) .layer-item,
    :host([data-tier="tablet"]) .layer-item {
      min-height: 38px;
    }
  `;

  darkMode = true;
  deviceTier = "desktop";
  clusterEnabled = true;
  layers: LayerVisibility = { satellite: false, road_net: false, traffic: false };
  viewMode: ViewMode = "2D";
  private _lo = false;

  connectedCallback(): void {
    super.connectedCallback();
    document.addEventListener("pointerdown", this._onPd, { capture: true });
    document.addEventListener("keydown", this._onKd);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    document.removeEventListener("pointerdown", this._onPd, { capture: true });
    document.removeEventListener("keydown", this._onKd);
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("darkMode")) {
      this.setAttribute("data-theme", this.darkMode ? "dark" : "light");
    }
    if (changed.has("deviceTier") || !this.hasAttribute("data-tier")) {
      this.setAttribute("data-tier", this.deviceTier);
    }
  }

  private _onPd = (event: PointerEvent): void => {
    if (this._lo && !event.composedPath().includes(this)) {
      this._lo = false;
    }
  };

  private _onKd = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this._lo) {
      this._lo = false;
    }
  };

  private _emit(eventName: string, detail?: unknown): void {
    this.dispatchEvent(new CustomEvent(eventName, { detail, bubbles: true, composed: true }));
  }

  protected render() {
    const hasLayerOverlay = this.layers.satellite || this.layers.traffic || this.viewMode === "3D";
    const menuItems = [
      ["vector", "标准矢量", !this.layers.satellite, () => this._emit("layers-change", { layers: { ...this.layers, satellite: false, road_net: false } } satisfies LayersChangeDetail)],
      ["satellite", "卫星+路网", this.layers.satellite, () => { const s = !this.layers.satellite; this._emit("layers-change", { layers: { ...this.layers, satellite: s, road_net: s } } satisfies LayersChangeDetail); }],
      ["traffic", "实时路况", this.layers.traffic, () => this._emit("layers-change", { layers: { ...this.layers, traffic: !this.layers.traffic } } satisfies LayersChangeDetail)],
      ["view-mode", `2D/3D (${this.viewMode})`, this.viewMode === "3D", () => this._emit("view-mode-change", { viewMode: this.viewMode === "2D" ? "3D" : "2D" } satisfies ViewModeChangeDetail)],
    ] as const;

    return html`
      <div class="stack">
        <div class="group" role="group" aria-label="缩放控制">
          <button
            type="button"
            class="ctrl-btn"
            data-control="zoom-in"
            aria-label="放大"
            title="放大"
            @click=${() => this._emit("zoom-in")}
          >
            ${renderCardIcon("plus", 20)}
          </button>
          <div class="divider"></div>
          <button
            type="button"
            class="ctrl-btn"
            data-control="zoom-out"
            aria-label="缩小"
            title="缩小"
            @click=${() => this._emit("zoom-out")}
          >
            ${renderCardIcon("minus", 20)}
          </button>
        </div>

        <div class="group">
          <button
            type="button"
            class=${this.clusterEnabled ? "ctrl-btn active" : "ctrl-btn"}
            data-control="cluster"
            aria-label="切换点聚合"
            aria-pressed=${String(this.clusterEnabled)}
            title=${this.clusterEnabled ? "关闭点聚合" : "开启点聚合"}
            @click=${() => this._emit("toggle-cluster")}
          >
            ${renderCardIcon(this.clusterEnabled ? "clusterOn" : "clusterOff", 20)}
          </button>
        </div>

        <div class="group">
          <button
            type="button"
            class="ctrl-btn"
            data-control="fit-all"
            aria-label="重置全览视野"
            title="重置全览视野"
            @click=${() => this._emit("fit-all")}
          >
            ${renderCardIcon("fitAll", 20)}
          </button>
        </div>

        <div class="layers-anchor">
          ${this._lo
            ? html`
                <div class="popover" role="menu" aria-label="地图图层">
                  ${menuItems.map(
                    ([id, label, active, onClick]) => html`
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked=${String(active)}
                        class=${active ? "layer-item active" : "layer-item"}
                        data-layer=${id}
                        @click=${onClick}
                      >
                        <span>${label}</span>
                        <span class="dot"></span>
                      </button>
                    `,
                  )}
                </div>
              `
            : nothing}

          <div class="group">
            <button
              type="button"
              class=${this._lo || hasLayerOverlay ? "ctrl-btn active" : "ctrl-btn"}
              data-control="layers"
              aria-label="地图图层"
              aria-expanded=${String(this._lo)}
              title="地图图层"
              @click=${() => {
                this._lo = !this._lo;
              }}
            >
              ${renderCardIcon("layers", 20)}
            </button>
          </div>
        </div>
      </div>
    `;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("amap-controls")) {
  customElements.define("amap-controls", AmapControls);
}

declare global {
  interface HTMLElementTagNameMap {
    "amap-controls": AmapControls;
  }
}
