import { LitElement, css, html, nothing } from "lit";
import { DEFAULT_CARD_TYPE } from "./config/schema";
import {
  fetchIntegrationConfig,
  mergeIntegrationWithCardConfig,
  type HaAmapIntegrationConfig,
} from "./data/integration-config";
import type { HaAmapCard } from "./ha-amap-card";
import { renderCardIcon } from "./icons";
import type { HaAmapCardConfig, HomeAssistant } from "./types/config";

export interface HaPanelInfo {
  title?: string;
  config?: {
    title?: string;
    entry_id?: string;
    version?: string;
  };
}

function navigateTo(path: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.history.pushState(null, "", path);
  window.dispatchEvent(new Event("location-changed"));
}

/**
 * Full-screen Home Assistant sidebar panel that mounts ha-amap-card.
 */
export class HaAmapPanel extends LitElement {
  static properties = {
    hass: { attribute: false },
    narrow: { type: Boolean },
    route: { attribute: false },
    panel: { attribute: false },
    _cfg: { state: true },
    _title: { state: true },
    _loading: { state: true },
    _err: { state: true },
  };

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: calc(100vh - var(--safe-area-inset-top, 0px));
      height: calc(100dvh - var(--safe-area-inset-top, 0px));
      margin-bottom: calc(-1 * var(--safe-area-inset-bottom, 0px));
      min-height: 0;
      overflow: hidden;
      box-sizing: border-box;
      background: var(--primary-background-color, #111111);
      color: var(--primary-text-color, #e5e7eb);
      font-family: inherit;
    }
    .panel-header {
      flex: 0 0 var(--header-height, 56px);
      height: var(--header-height, 56px);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 0 8px 0 12px;
      box-sizing: border-box;
      background: var(--app-header-background-color, var(--primary-color, #101218));
      color: var(--app-header-text-color, #ffffff);
      border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.1));
      user-select: none;
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .header-title {
      font-size: 19px;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .icon-btn {
      width: 40px;
      height: 40px;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: inherit;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex: 0 0 40px;
      padding: 0;
    }
    .icon-btn:hover {
      background: rgba(127, 127, 127, 0.18);
    }
    .panel-body {
      flex: 1 1 auto;
      min-height: 0;
      width: 100%;
      position: relative;
      overflow: hidden;
    }
    .panel-body > ha-amap-card {
      position: absolute;
      inset: 0;
      display: block;
      width: 100%;
      height: 100%;
    }
    .state-box {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 24px calc(24px + max(var(--safe-area-inset-bottom, 0px), env(safe-area-inset-bottom, 0px)));
      box-sizing: border-box;
    }
    .state-card {
      width: min(380px, 100%);
      padding: 20px;
      border-radius: 16px;
      background: var(--ha-card-background, var(--card-background-color, #1c1c1c));
      border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
      color: var(--primary-text-color, #e5e7eb);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .state-title {
      font-size: 16px;
      font-weight: 700;
      margin: 0;
    }
    .state-desc {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      color: var(--secondary-text-color, #9ca3af);
    }
    .state-btn {
      align-self: flex-start;
      height: 36px;
      padding: 0 14px;
      border: 0;
      border-radius: 10px;
      background: var(--primary-color, #03a9f4);
      color: #ffffff;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
  `;

  narrow = false;
  route?: unknown;
  panel?: HaPanelInfo;

  private _hs?: HomeAssistant;
  private _cfg: HaAmapCardConfig | null = null;
  private _title = "";
  private _loading = true;
  private _err: string | null = null;
  private _lk = "";
  private _seq = 0;
  private _wd = false;
  private _ws = false;
  private _qp = false;

  get hass(): HomeAssistant | undefined {
    return this._hs;
  }

  private _nk(): string {
    return `${this.panel?.config?.entry_id ?? ""}:${this.panel?.config?.version ?? ""}`;
  }

  private _ml(): void {
    if (!this._hs?.callWS || this._hs.connected === false) {
      return;
    }
    const nextKey = this._nk();
    if (this._lk !== nextKey || (!this._cfg && !this._loading && !this._err)) {
      void this._ld(nextKey);
    }
  }

  private _sl(): void {
    if (!this._hs?.callWS || this._hs.connected === false) {
      if (!this._cfg && !this._err) {
        this._loading = true;
      }
      return;
    }
    // Wait one microtask when hass is set before panel so only one WebSocket call runs.
    if (!this.panel && !this._qp) {
      this._qp = true;
      queueMicrotask(() => {
        this._qp = false;
        if (this.isConnected) {
          this._ml();
        }
      });
      return;
    }
    this._ml();
  }

  set hass(value: HomeAssistant | undefined) {
    const reconnected = this._wd && value?.connected !== false;
    const started = this._ws && value?.config?.state === "RUNNING";
    this._wd = value?.connected === false;
    this._ws = Boolean(value?.config?.state && value.config.state !== "RUNNING");
    this._hs = value;
    const card = this.renderRoot?.querySelector("ha-amap-card") as HaAmapCard | null;
    if (card && value) {
      card.hass = value;
    }
    if ((reconnected || started) && (!this._cfg || this._err)) {
      this._err = null;
      this._lk = "";
    }
    this._sl();
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("panel")) {
      this._ml();
    }
    if (changed.has("_cfg")) {
      const card = this.renderRoot?.querySelector("ha-amap-card") as HaAmapCard | null;
      if (card && this._cfg) {
        card.setConfig(this._cfg);
        if (this._hs) {
          card.hass = this._hs;
        }
      }
    } else if (changed.has("hass") && this._hs) {
      const card = this.renderRoot?.querySelector("ha-amap-card") as HaAmapCard | null;
      if (card) {
        card.hass = this._hs;
      }
    }
  }

  private async _ld(loadKey: string): Promise<void> {
    const seq = ++this._seq;
    this._lk = loadKey;
    this._loading = true;
    this._err = null;

    const payload: HaAmapIntegrationConfig | null = await fetchIntegrationConfig(
      this._hs,
      true,
    );
    if (!this.isConnected && seq !== this._seq) {
      return;
    }
    if (seq !== this._seq) {
      return;
    }
    this._loading = false;

    if (!payload) {
      this._cfg = null;
      this._err = "无法从 Home Assistant 读取 HA AMap 集成配置。";
      return;
    }
    if (!payload.configured) {
      this._cfg = null;
      this._err = "HA AMap 集成尚未完成配置，请前往设备与服务中添加集成。";
      return;
    }
    this._title = payload.sidebar_title ?? "";
    const merged = mergeIntegrationWithCardConfig(payload, { type: DEFAULT_CARD_TYPE });
    merged.enable_zone_edit = merged.enable_zone_edit ?? true;
    merged.enable_road_snap = merged.enable_road_snap ?? true;
    this._cfg = merged;
  }

  private _tm(): void {
    this.dispatchEvent(
      new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true }),
    );
  }

  private _os(): void {
    navigateTo("/config/integrations/integration/ha_amap");
  }

  protected render() {
    const title = this.panel?.config?.title || this.panel?.title || this._title || "地图 · 高德";
    const isAdmin = Boolean(this._hs?.user?.is_admin);
    const hasHaMenuBtn =
      typeof customElements !== "undefined" && Boolean(customElements.get("ha-menu-button"));

    return html`
      <header class="panel-header">
        <div class="header-left">
          ${hasHaMenuBtn
            ? html`<ha-menu-button .hass=${this._hs} .narrow=${this.narrow}></ha-menu-button>`
            : this.narrow
              ? html`
                  <button
                    type="button"
                    class="icon-btn"
                    data-action="toggle-menu"
                    aria-label="菜单"
                    @click=${this._tm}
                  >
                    ${renderCardIcon("menu", 22)}
                  </button>
                `
              : nothing}
          <span class="header-title">${title}</span>
        </div>
        ${isAdmin
          ? html`
              <button
                type="button"
                class="icon-btn"
                data-action="open-settings"
                aria-label="集成配置"
                title="集成配置"
                @click=${this._os}
              >
                ${renderCardIcon("settings", 20)}
              </button>
            `
          : nothing}
      </header>
      <main class="panel-body">
        ${this._cfg
          ? html`<ha-amap-card layout="panel" data-ha-panel></ha-amap-card>`
          : this._loading
            ? html`
                <div class="state-box" data-panel-state="loading">
                  <div class="state-card">
                    <h4 class="state-title">正在加载${title}</h4>
                    <p class="state-desc">正在读取 HA AMap 集成配置...</p>
                  </div>
                </div>
              `
            : html`
                <div class="state-box" data-panel-state="error">
                  <div class="state-card">
                    <h4 class="state-title">${title}暂不可用</h4>
                    <p class="state-desc">${this._err ?? "请检查 HA AMap 集成配置。"}</p>
                    <div style="display:flex;gap:8px">
                      <button
                        type="button"
                        class="state-btn"
                        data-action="retry-load"
                        @click=${() => {
                          this._err = null;
                          this._lk = "";
                          this._ml();
                        }}
                      >
                        重试
                      </button>
                      ${isAdmin
                        ? html`
                            <button
                              type="button"
                              class="state-btn"
                              data-action="open-settings"
                              @click=${this._os}
                            >
                              前往集成配置
                            </button>
                          `
                        : nothing}
                    </div>
                  </div>
                </div>
              `}
      </main>
    `;
  }
}

/**
 * Adds the ha-amap-panel custom element to customElements.
 */
export function registerHaAmapPanel(): void {
  if (typeof customElements !== "undefined" && !customElements.get("ha-amap-panel")) {
    customElements.define("ha-amap-panel", HaAmapPanel);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "ha-amap-panel": HaAmapPanel;
  }
}
