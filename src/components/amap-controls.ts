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
    clusterEnabled: { type: Boolean },
    layers: { type: Object },
    viewMode: { type: String },
    _layersOpen: { state: true },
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
      --_bg: var(--ha-card-background, var(--card-background-color, #1c1c1c));
      --_fg: var(--primary-text-color, #e1e1e1);
      --_bdr: var(--divider-color, rgba(255, 255, 255, 0.12));
      --_sh: 0 2px 10px rgba(0, 0, 0, 0.28);
    }

    :host([data-theme="light"]) {
      --_bg: var(--ha-card-background, var(--card-background-color, #ffffff));
      --_fg: var(--primary-text-color, #212121);
      --_bdr: var(--divider-color, rgba(0, 0, 0, 0.1));
      --_sh: 0 2px 10px rgba(0, 0, 0, 0.14);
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
      background: var(--_bg);
      border: 1px solid var(--_bdr);
      box-shadow: var(--_sh);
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
      color: var(--_fg);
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
      background: var(--_bdr);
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
      background: var(--_bg);
      border: 1px solid var(--_bdr);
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
      color: var(--_fg);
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
  `;

  darkMode = true;
  clusterEnabled = true;
  layers: LayerVisibility = { satellite: false, road_net: false, traffic: false };
  viewMode: ViewMode = "2D";
  private _layersOpen = false;

  connectedCallback(): void {
    super.connectedCallback();
    document.addEventListener("pointerdown", this._onDocumentPointerDown, { capture: true });
    document.addEventListener("keydown", this._onDocumentKeyDown);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    document.removeEventListener("pointerdown", this._onDocumentPointerDown, { capture: true });
    document.removeEventListener("keydown", this._onDocumentKeyDown);
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("darkMode")) {
      this.setAttribute("data-theme", this.darkMode ? "dark" : "light");
    }
  }

  private _onDocumentPointerDown = (event: PointerEvent): void => {
    if (this._layersOpen && !event.composedPath().includes(this)) {
      this._layersOpen = false;
    }
  };

  private _onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this._layersOpen) {
      this._layersOpen = false;
    }
  };

  private _emit(eventName: string): void {
    this.dispatchEvent(new CustomEvent(eventName, { bubbles: true, composed: true }));
  }

  private _selectStandardVector(): void {
    this._emitLayers({ ...this.layers, satellite: false, road_net: false });
  }

  private _toggleSatelliteRoadNet(): void {
    const nextSatellite = !this.layers.satellite;
    this._emitLayers({ ...this.layers, satellite: nextSatellite, road_net: nextSatellite });
  }

  private _toggleTraffic(): void {
    this._emitLayers({ ...this.layers, traffic: !this.layers.traffic });
  }

  private _emitLayers(layers: LayerVisibility): void {
    this.dispatchEvent(
      new CustomEvent<LayersChangeDetail>("layers-change", {
        detail: { layers },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _toggleViewMode(): void {
    const nextMode: ViewMode = this.viewMode === "2D" ? "3D" : "2D";
    this.dispatchEvent(
      new CustomEvent<ViewModeChangeDetail>("view-mode-change", {
        detail: { viewMode: nextMode },
        bubbles: true,
        composed: true,
      }),
    );
  }

  protected render() {
    const hasLayerOverlay = this.layers.satellite || this.layers.traffic || this.viewMode === "3D";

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
          ${this._layersOpen
            ? html`
                <div class="popover" role="menu" aria-label="地图图层">
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked=${String(!this.layers.satellite)}
                    class=${!this.layers.satellite ? "layer-item active" : "layer-item"}
                    data-layer="vector"
                    @click=${this._selectStandardVector}
                  >
                    <span>标准矢量</span>
                    <span class="dot"></span>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked=${String(this.layers.satellite)}
                    class=${this.layers.satellite ? "layer-item active" : "layer-item"}
                    data-layer="satellite"
                    @click=${this._toggleSatelliteRoadNet}
                  >
                    <span>卫星+路网</span>
                    <span class="dot"></span>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked=${String(this.layers.traffic)}
                    class=${this.layers.traffic ? "layer-item active" : "layer-item"}
                    data-layer="traffic"
                    @click=${this._toggleTraffic}
                  >
                    <span>实时路况</span>
                    <span class="dot"></span>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked=${String(this.viewMode === "3D")}
                    class=${this.viewMode === "3D" ? "layer-item active" : "layer-item"}
                    data-layer="view-mode"
                    @click=${this._toggleViewMode}
                  >
                    <span>2D/3D (${this.viewMode})</span>
                    <span class="dot"></span>
                  </button>
                </div>
              `
            : nothing}

          <div class="group">
            <button
              type="button"
              class=${this._layersOpen || hasLayerOverlay ? "ctrl-btn active" : "ctrl-btn"}
              data-control="layers"
              aria-label="地图图层"
              aria-expanded=${String(this._layersOpen)}
              title="地图图层"
              @click=${() => {
                this._layersOpen = !this._layersOpen;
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
