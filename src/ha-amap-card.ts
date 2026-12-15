import { LitElement, css, html, nothing } from "lit";
import {
  mapInitCircuitBreaker,
  type CircuitBreakerSnapshot,
  type InitTrigger,
} from "./amap/circuit-breaker";
import { AmapMapRenderer } from "./amap/map-renderer";
import type { PluginAllowlistContext } from "./amap/plugin-allowlist";
import "./components/amap-controls";
import "./components/amap-overview";
import type { LayersChangeDetail, ViewModeChangeDetail } from "./components/amap-controls";
import type { SheetHeightChangeDetail, SheetSnapChangeDetail } from "./components/amap-bottom-sheet";
import type {
  SelectEntityDetail,
  SidebarLayoutChangeDetail,
  TabChangeDetail,
} from "./components/amap-overview";
import {
  DEFAULT_CARD_TYPE,
  computeCardSize,
  getHaAmapCardConfigForm,
  getStubConfig,
  HA_AMAP_GRID_OPTIONS,
  normalizeConfig,
} from "./config/schema";
import { parseEntities, type ParsedEntitiesSnapshot } from "./data/entities";
import type { CameraLayoutMode } from "./geo/camera-math";
import type { SheetDetent } from "./gesture/sheet-gesture";
import { renderCardIcon } from "./icons";
import type {
  CustomCardEntry,
  HaAmapCardConfig,
  HaConfigForm,
  HomeAssistant,
  LayerVisibility,
  LovelaceGridOptions,
  ResolvedHaAmapCardConfig,
  TabId,
  ViewMode,
} from "./types/config";

const COMPACT_HEIGHT_THRESHOLD_PX = 420;
const MOBILE_WIDTH_THRESHOLD_PX = 600;
const DEFAULT_SIDEBAR_WIDTH_PX = 300;
const LOGO_GUARD_STYLE_ATTR = "data-ha-amap-logo-guard";

const EMPTY_SNAPSHOT: ParsedEntitiesSnapshot = {
  people: [],
  devices: [],
  zones: [],
  allById: new Map(),
  hasStandaloneDevices: false,
  availableTabs: ["people", "zones"],
};

const LOGO_GUARD_CSS = `
ha-amap-card .amap-light-host .amap-logo,
ha-amap-card .amap-light-host .amap-copyright {
  transform: translate(
    var(--amap-left-clear, 0px),
    calc(-1 * var(--amap-bottom-clear, 0px))
  ) !important;
  transition: transform 220ms cubic-bezier(0.2, 0, 0, 1);
  visibility: visible !important;
  pointer-events: auto;
}
`.trim();

function hasPanelAncestor(element: HTMLElement): boolean {
  let current: Node | null = element;
  while (current) {
    if (current instanceof HTMLElement) {
      const tag = current.tagName.toUpperCase();
      if (tag === "HUI-PANEL-VIEW") {
        return true;
      }
      if (tag === "HUI-SECTIONS-VIEW" || tag === "HUI-MASONRY-VIEW" || tag === "HUI-GRID-SECTION") {
        return false;
      }
      if (current.parentElement) {
        current = current.parentElement;
        continue;
      }
    }
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

function buildOverlaySignature(snapshot: ParsedEntitiesSnapshot): string {
  const parts: string[] = [];
  for (const entity of snapshot.allById.values()) {
    parts.push(
      `${entity.entityId}:${entity.state}:${entity.gcjLng ?? ""},${entity.gcjLat ?? ""}:${entity.radius}:${entity.currentZoneId ?? ""}:${entity.displayName}`,
    );
  }
  return parts.join("|");
}

export class HaAmapCard extends LitElement {
  static properties = {
    layout: { type: String },
    _config: { state: true },
    _snapshot: { state: true },
    _darkMode: { state: true },
    _layoutMode: { state: true },
    _containerHeight: { state: true },
    _activeTab: { state: true },
    _selectedEntityId: { state: true },
    _sheetDetent: { state: true },
    _sidebarCollapsed: { state: true },
    _clusterEnabled: { state: true },
    _layers: { state: true },
    _viewMode: { state: true },
    _circuitSnapshot: { state: true },
    _mapErrorMessage: { state: true },
  };

  static styles = css`
    :host {
      display: block;
      position: relative;
      width: 100%;
      height: 100%;
      min-height: 120px;
      contain: layout style;
      overflow: hidden;
      background: var(--primary-background-color, #11131a);
      color: var(--primary-text-color, #e5e7eb);
      font-family: inherit;
      --panel-bleed-bottom: 0px;
      --amap-left-clear: 0px;
      --amap-bottom-clear: 0px;
      --_card-bg: var(--ha-card-background, var(--card-background-color, #1c1c1c));
      --_fg: var(--primary-text-color, #f3f4f6);
      --_sub: var(--secondary-text-color, #9ca3af);
      --_bdr: var(--divider-color, rgba(255, 255, 255, 0.12));
      --_backdrop: radial-gradient(circle at 25% 20%, rgba(3, 169, 244, 0.14), rgba(17, 19, 26, 0.92) 70%);
    }

    :host([data-theme="light"]) {
      --_card-bg: var(--ha-card-background, var(--card-background-color, #ffffff));
      --_fg: var(--primary-text-color, #1f2937);
      --_sub: var(--secondary-text-color, #4b5563);
      --_bdr: var(--divider-color, rgba(0, 0, 0, 0.1));
      --_backdrop: radial-gradient(circle at 25% 20%, rgba(3, 169, 244, 0.12), rgba(244, 246, 250, 0.94) 70%);
    }

    :host([data-panel="true"]) {
      --panel-bleed-bottom: var(--view-container-inset-bottom, 0px);
    }

    .map-slot-wrap {
      position: absolute;
      inset: 0;
      z-index: 1;
    }

    ::slotted([slot="map"]) {
      width: 100%;
      height: 100%;
      display: block;
    }

    .overlay-root {
      position: absolute;
      inset: 0;
      z-index: 2;
      pointer-events: none;
    }

    .status-backdrop {
      position: absolute;
      inset: 0;
      z-index: 6;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      pointer-events: auto;
      background: var(--_backdrop);
      box-sizing: border-box;
    }

    .status-card {
      width: min(380px, 100%);
      padding: 20px;
      border-radius: 16px;
      background: var(--_card-bg);
      color: var(--_fg);
      border: 1px solid var(--_bdr);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-sizing: border-box;
    }

    .status-head {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 16px;
      font-weight: 700;
    }

    .status-icon {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 36px;
      background: rgba(3, 169, 244, 0.16);
      color: var(--primary-color, #03a9f4);
    }

    .status-icon.error {
      background: rgba(239, 68, 68, 0.18);
      color: #ef4444;
    }

    .status-desc {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      color: var(--_sub);
    }

    .status-list {
      margin: 0;
      padding-inline-start: 18px;
      font-size: 12px;
      line-height: 1.6;
      color: var(--_sub);
    }

    .status-meta {
      font-size: 12px;
      padding: 8px 10px;
      border-radius: 10px;
      background: rgba(127, 127, 127, 0.12);
    }

    .retry-btn {
      align-self: flex-start;
      display: inline-flex;
      align-items: center;
      gap: 6px;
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

  static getConfigForm(): HaConfigForm {
    return getHaAmapCardConfigForm();
  }

  static getStubConfig(): HaAmapCardConfig {
    return getStubConfig();
  }

  layout?: string;

  private _config: ResolvedHaAmapCardConfig = normalizeConfig({ type: DEFAULT_CARD_TYPE });
  private _snapshot: ParsedEntitiesSnapshot = EMPTY_SNAPSHOT;
  private _darkMode = true;
  private _layoutMode: CameraLayoutMode = "mobile";
  private _isPanel = true;
  private _containerWidth = 0;
  private _containerHeight = 0;
  private _activeTab: TabId = "people";
  private _selectedEntityId: string | null = null;
  private _sheetDetent: SheetDetent = "half";
  private _sheetVisibleHeight = 0;
  private _sheetHalfHeight = 0;
  private _sidebarWidth = DEFAULT_SIDEBAR_WIDTH_PX;
  private _sidebarCollapsed = false;
  private _clusterEnabled = true;
  private _layers: LayerVisibility = { satellite: false, road_net: false, traffic: false };
  private _viewMode: ViewMode = "2D";
  private _circuitSnapshot: CircuitBreakerSnapshot = mapInitCircuitBreaker.getSnapshot();
  private _mapErrorMessage: string | null = null;

  private _hass?: HomeAssistant;
  private _lightHost: HTMLElement | null = null;
  private _resizeObserver?: ResizeObserver;
  private _renderer: AmapMapRenderer;
  private _autofitPaused = false;
  private _needsInitialFit = true;
  private _contextLostPendingRecovery = false;
  private _lastOverlaySignature = "";
  private _activeConfigKeySignature = "";
  private _initInFlight: Promise<void> | null = null;
  private _retryTimer?: number;

  constructor() {
    super();
    this._renderer = new AmapMapRenderer(
      {
        onSelectEntity: (entityId) => this._handleSelectEntity(entityId),
        onCircuitStateChange: (snapshot) => {
          this._circuitSnapshot = snapshot;
          this._syncHostAttributes();
        },
        onMapReady: () => {
          this._mapErrorMessage = null;
          this._contextLostPendingRecovery = false;
          this._renderMapEntities();
          if (this._needsInitialFit && this._config.auto_fit && !this._autofitPaused) {
            this._needsInitialFit = false;
            this._fitAll(true);
          }
        },
        onMapError: (error) => {
          this._mapErrorMessage = error.message;
        },
        onContextLost: () => {
          this._contextLostPendingRecovery = true;
        },
      },
      mapInitCircuitBreaker,
    );
  }

  get hass(): HomeAssistant | undefined {
    return this._hass;
  }

  set hass(value: HomeAssistant | undefined) {
    this._hass = value;
    const nextDark = this._resolveDarkMode(value);
    const themeChanged = nextDark !== this._darkMode;
    this._darkMode = nextDark;

    this._refreshEntities();

    if (themeChanged) {
      this._renderer.setTheme(
        this._darkMode,
        this._config.dark_map_style,
        this._config.light_map_style,
      );
      this._renderMapEntities();
    }
    this._syncHostAttributes();
  }

  setConfig(rawConfig: HaAmapCardConfig): void {
    const resolved = normalizeConfig(rawConfig);
    const prevKeySignature = this._activeConfigKeySignature;
    const nextKeySignature = `${resolved.amap_key}|${resolved.security_js_code}|${resolved.service_host ?? ""}`;

    this._config = resolved;
    this._activeTab = resolved.default_tab;
    this._sheetDetent = resolved.default_sheet_snap;
    this._layers = { ...resolved.default_layers };
    this._clusterEnabled = resolved.cluster_markers;
    this._viewMode = resolved.view_mode;
    this._darkMode = this._resolveDarkMode(this._hass);
    this._activeConfigKeySignature = nextKeySignature;

    this._refreshEntities();
    this._syncHostAttributes();

    if (!resolved.amap_key) {
      if (this._renderer.isInitialized()) {
        this._renderer.destroy();
      }
      return;
    }

    if (
      this.isConnected &&
      prevKeySignature !== nextKeySignature &&
      this._containerWidth > 0 &&
      this._containerHeight > 0
    ) {
      if (this._renderer.isInitialized()) {
        this._renderer.destroy();
      }
      this._needsInitialFit = true;
      void this._ensureMapInitialized("mount");
    } else if (this._renderer.isInitialized()) {
      this._renderer.setTheme(
        this._darkMode,
        this._config.dark_map_style,
        this._config.light_map_style,
      );
      this._renderer.setLayers(this._layers);
      this._renderer.getMap()?.setPitch?.(this._viewMode === "3D" ? 45 : 0, false, 250);
      this._renderMapEntities();
    } else if (this._initInFlight) {
      this._renderer.setTheme(
        this._darkMode,
        this._config.dark_map_style,
        this._config.light_map_style,
      );
      this._renderer.setLayers(this._layers);
    }
  }

  getGridOptions(): LovelaceGridOptions {
    return { ...HA_AMAP_GRID_OPTIONS };
  }

  getCardSize(): number {
    return computeCardSize(this._config);
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._ensureLightDomNodes();
    this._circuitSnapshot = mapInitCircuitBreaker.getSnapshot();
    this._attachGlobalListeners();
    this._startResizeObserver();
    this._syncHostAttributes();

    if (
      this._config.amap_key &&
      this._containerWidth > 0 &&
      this._containerHeight > 0 &&
      !this._renderer.isInitialized()
    ) {
      void this._ensureMapInitialized("mount");
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._resizeObserver?.disconnect();
    this._resizeObserver = undefined;
    this._detachGlobalListeners();
    this._clearRetryTimer();
    this._initInFlight = null;
    this._renderer.destroy();
  }

  private _clearRetryTimer(): void {
    if (this._retryTimer !== undefined) {
      window.clearTimeout(this._retryTimer);
      this._retryTimer = undefined;
    }
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("layout")) {
      this._updateLayoutMetrics(this._containerWidth, this._containerHeight);
    }
    this._syncHostAttributes();
  }

  private _resolveDarkMode(hass?: HomeAssistant): boolean {
    if (this._config.theme_mode === "dark") {
      return true;
    }
    if (this._config.theme_mode === "light") {
      return false;
    }
    return Boolean(hass?.themes?.darkMode ?? false);
  }

  private _resolveIsPanel(height: number): boolean {
    if (this.layout === "panel") {
      return true;
    }
    if (this.layout === "grid" || this.layout === "masonry") {
      return false;
    }
    if (hasPanelAncestor(this)) {
      return true;
    }
    return height === 0 || height >= COMPACT_HEIGHT_THRESHOLD_PX;
  }

  private _getPluginContext(): PluginAllowlistContext {
    return {
      enableGeocoder: this._config.enable_geocoder,
      enableZoneEdit: this._config.enable_zone_edit,
      isAdmin: Boolean(this._hass?.user?.is_admin),
    };
  }

  private _ensureLightDomNodes(): void {
    if (!this.querySelector(`:scope > style[${LOGO_GUARD_STYLE_ATTR}]`)) {
      const style = document.createElement("style");
      style.setAttribute(LOGO_GUARD_STYLE_ATTR, "true");
      style.textContent = LOGO_GUARD_CSS;
      this.appendChild(style);
    }

    const existingHost = this.querySelector(":scope > .amap-light-host");
    if (existingHost instanceof HTMLElement) {
      this._lightHost = existingHost;
    } else {
      const host = document.createElement("div");
      host.setAttribute("slot", "map");
      host.className = "amap-light-host";
      host.style.cssText =
        "width:100%;height:100%;position:relative;display:block;touch-action:none;";
      this.appendChild(host);
      this._lightHost = host;
    }
  }

  private _attachGlobalListeners(): void {
    window.addEventListener("online", this._onWindowOnline);
    document.addEventListener("visibilitychange", this._onVisibilityChange);
  }

  private _detachGlobalListeners(): void {
    window.removeEventListener("online", this._onWindowOnline);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
  }

  private _onWindowOnline = (): void => {
    this._circuitSnapshot = mapInitCircuitBreaker.getSnapshot();
    if (this._circuitSnapshot.state === "OPEN") {
      return;
    }
    if (
      this._config.amap_key &&
      !this._renderer.isInitialized() &&
      this._containerWidth > 0 &&
      this._containerHeight > 0
    ) {
      void this._ensureMapInitialized("online");
    }
  };

  private _onVisibilityChange = (): void => {
    if (document.visibilityState !== "visible") {
      return;
    }
    this._circuitSnapshot = mapInitCircuitBreaker.getSnapshot();
    if (this._circuitSnapshot.state === "OPEN") {
      return;
    }
    if (
      this._config.amap_key &&
      (this._contextLostPendingRecovery || !this._renderer.isInitialized()) &&
      this._containerWidth > 0 &&
      this._containerHeight > 0
    ) {
      this._contextLostPendingRecovery = false;
      void this._ensureMapInitialized("visibility");
    }
  };

  private _startResizeObserver(): void {
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    this._resizeObserver?.disconnect();
    this._resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      const width = Math.round(entry?.contentRect.width ?? this.clientWidth);
      const height = Math.round(entry?.contentRect.height ?? this.clientHeight);
      this._handleResize(width, height);
    });
    this._resizeObserver.observe(this);

    const rect = this.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      this._handleResize(Math.round(rect.width), Math.round(rect.height));
    }
  }

  private _handleResize(width: number, height: number): void {
    const wasZero = this._containerWidth <= 0 || this._containerHeight <= 0;
    this._containerWidth = width;
    this._containerHeight = height;

    if (width <= 0 || height <= 0) {
      return;
    }

    this._updateLayoutMetrics(width, height);

    if (this._renderer.isInitialized()) {
      this._renderer.resize();
      if (wasZero && this._needsInitialFit && this._config.auto_fit && !this._autofitPaused) {
        this._needsInitialFit = false;
        this._fitAll(true);
      }
      return;
    }

    if (this._config.amap_key && mapInitCircuitBreaker.getState() !== "OPEN") {
      void this._ensureMapInitialized(wasZero ? "resize" : "mount");
    }
  }

  private _updateLayoutMetrics(width: number, height: number): void {
    const isPanel = this._resolveIsPanel(height);
    this._isPanel = isPanel;

    if (!isPanel && height > 0 && height < COMPACT_HEIGHT_THRESHOLD_PX) {
      this._layoutMode = "compact";
    } else if (width > MOBILE_WIDTH_THRESHOLD_PX) {
      this._layoutMode = "desktop";
    } else {
      this._layoutMode = "mobile";
    }

    if (height > 0) {
      this._sheetHalfHeight = Math.round(height * 0.5);
      if (this._sheetVisibleHeight === 0) {
        this._sheetVisibleHeight = this._sheetHalfHeight;
      }
    }

    this._updateLogoClearance();
    this._syncHostAttributes();
  }

  private _updateLogoClearance(): void {
    let leftClear = 0;
    let bottomClear = 0;

    if (this._layoutMode === "mobile") {
      const half = this._sheetHalfHeight || Math.round(this._containerHeight * 0.5);
      const visible = this._sheetVisibleHeight || half;
      bottomClear = Math.min(visible, half) + 6;
    } else if (this._layoutMode === "desktop") {
      bottomClear = 8;
      leftClear = this._sidebarCollapsed ? 0 : this._sidebarWidth + 16;
    } else {
      bottomClear = 4;
      leftClear = 4;
    }

    this.style.setProperty("--amap-left-clear", `${Math.max(0, Math.round(leftClear))}px`);
    this.style.setProperty("--amap-bottom-clear", `${Math.max(0, Math.round(bottomClear))}px`);
  }

  private _syncHostAttributes(): void {
    this.setAttribute("data-layout-mode", this._layoutMode);
    this.setAttribute("data-circuit-state", this._circuitSnapshot.state);
    this.setAttribute("data-tab", this._activeTab);
    this.setAttribute(
      "data-detent",
      this._layoutMode === "mobile" ? this._sheetDetent : "none",
    );
    this.setAttribute("data-theme", this._darkMode ? "dark" : "light");
    this.setAttribute("data-panel", String(this._isPanel));
  }

  private _refreshEntities(): void {
    if (!this._hass) {
      this._snapshot = EMPTY_SNAPSHOT;
      return;
    }

    const nextSnapshot = parseEntities(this._hass, this._config);
    this._snapshot = nextSnapshot;

    if (!nextSnapshot.availableTabs.includes(this._activeTab)) {
      this._activeTab = nextSnapshot.availableTabs[0] ?? "people";
    }
    if (this._selectedEntityId && !nextSnapshot.allById.has(this._selectedEntityId)) {
      this._selectedEntityId = null;
    }

    const nextSig = buildOverlaySignature(nextSnapshot);
    if (nextSig !== this._lastOverlaySignature) {
      this._lastOverlaySignature = nextSig;
      this._renderMapEntities();
      if (this._needsInitialFit && this._renderer.isInitialized() && this._config.auto_fit && !this._autofitPaused) {
        this._needsInitialFit = false;
        this._fitAll(true);
      }
    }
  }

  private _ensureMapInitialized(trigger: InitTrigger): Promise<void> {
    if (!this._config.amap_key || !this._lightHost) {
      return Promise.resolve();
    }
    if (this._renderer.isInitialized() && !this._contextLostPendingRecovery) {
      return Promise.resolve();
    }
    if (this._initInFlight) {
      return this._initInFlight;
    }

    this._circuitSnapshot = mapInitCircuitBreaker.getSnapshot();
    if (this._circuitSnapshot.state === "OPEN") {
      this._syncHostAttributes();
      return Promise.resolve();
    }

    const activeStyle = this._darkMode
      ? this._config.dark_map_style
      : this._config.light_map_style;

    const runInit = async (): Promise<void> => {
      try {
        if (!this._lightHost) {
          return;
        }
        const initialized = await this._renderer.init({
          lightHost: this._lightHost,
          amapKey: this._config.amap_key,
          securityJsCode: this._config.security_js_code,
          serviceHost: this._config.service_host,
          mapStyle: activeStyle,
          viewMode: this._viewMode,
          zoom: this._config.default_zoom,
          layers: this._layers,
          clusterMarkers: this._clusterEnabled,
          pluginContext: this._getPluginContext(),
          trigger,
        });

        this._circuitSnapshot = mapInitCircuitBreaker.getSnapshot();
        this._syncHostAttributes();

        if (initialized && this.isConnected) {
          this._clearRetryTimer();
          this._renderer.setTheme(
            this._darkMode,
            this._config.dark_map_style,
            this._config.light_map_style,
          );
          this._renderer.setLayers(this._layers);
          if (this._viewMode === "3D") {
            this._renderer.getMap()?.setPitch?.(45, false, 0);
          }
          this._renderMapEntities();
          if (this._needsInitialFit && this._config.auto_fit && !this._autofitPaused) {
            this._needsInitialFit = false;
            this._fitAll(true);
          }
        } else if (
          !initialized &&
          this.isConnected &&
          this._config.amap_key &&
          this._circuitSnapshot.state === "CLOSED" &&
          this._retryTimer === undefined
        ) {
          this._retryTimer = window.setTimeout(() => {
            this._retryTimer = undefined;
            if (this.isConnected && mapInitCircuitBreaker.getState() === "CLOSED") {
              void this._ensureMapInitialized("retry");
            }
          }, 80);
        }
      } finally {
        if (this._initInFlight === promise) {
          this._initInFlight = null;
        }
      }
    };

    const promise = runInit();
    this._initInFlight = promise;
    return promise;
  }

  private _renderMapEntities(): void {
    if (!this._renderer.isInitialized()) {
      return;
    }
    this._renderer.renderEntities({
      snapshot: this._snapshot,
      activeTab: this._activeTab,
      selectedEntityId: this._selectedEntityId,
      config: {
        show_zone_radius: this._config.show_zone_radius,
        cluster_markers: this._clusterEnabled,
        theme_mode: this._config.theme_mode,
      },
      isDark: this._darkMode,
    });
  }

  private _fitAll(immediately: boolean): void {
    if (!this._renderer.isInitialized()) {
      return;
    }
    this._renderer.fitAll({
      snapshot: this._snapshot,
      activeTab: this._activeTab,
      layoutMode: this._layoutMode,
      halfHeight: this._sheetHalfHeight || Math.round(this._containerHeight * 0.5),
      sidebarWidth: this._sidebarWidth,
      sidebarCollapsed: this._sidebarCollapsed,
      fitZones: this._activeTab === "zones" || this._config.fit_zones,
      immediately,
    });
  }

  private _handleSelectEntity(entityId: string): void {
    if (this._layoutMode === "compact") {
      this.dispatchEvent(
        new CustomEvent("hass-more-info", {
          detail: { entityId },
          bubbles: true,
          composed: true,
        }),
      );
      return;
    }

    this._selectedEntityId = entityId;
    this._autofitPaused = true;

    if (this._layoutMode === "mobile") {
      this._sheetDetent = "half";
      const half = this._sheetHalfHeight || Math.round(this._containerHeight * 0.5);
      this._sheetVisibleHeight = half;
      this._updateLogoClearance();
    }

    this._renderMapEntities();
    this._syncHostAttributes();

    const entity = this._snapshot.allById.get(entityId);
    if (entity && entity.hasLocation) {
      const halfHeight = this._sheetHalfHeight || Math.round(this._containerHeight * 0.5);
      this._renderer.focusEntity(entity, {
        layoutMode: this._layoutMode,
        sheetVisibleHeight: this._layoutMode === "mobile" ? halfHeight : this._sheetVisibleHeight,
        halfHeight,
        sidebarWidth: this._sidebarWidth,
        sidebarCollapsed: this._sidebarCollapsed,
      });
    }
  }

  private _onTabChange(event: CustomEvent<TabChangeDetail>): void {
    this._activeTab = event.detail.tab;
    this._selectedEntityId = null;
    this._renderMapEntities();
    this._syncHostAttributes();

    if (this._config.auto_fit && !this._autofitPaused) {
      this._fitAll(false);
    }
  }

  private _onBackToList(): void {
    this._selectedEntityId = null;
    this._renderMapEntities();
  }

  private _onSheetHeightChange(event: CustomEvent<SheetHeightChangeDetail>): void {
    this._sheetVisibleHeight = event.detail.sheetVisibleHeight;
    if (event.detail.halfHeight > 0) {
      this._sheetHalfHeight = event.detail.halfHeight;
    }
    this._updateLogoClearance();
  }

  private _onSheetSnapChange(event: CustomEvent<SheetSnapChangeDetail>): void {
    this._sheetDetent = event.detail.detent;
    this._syncHostAttributes();
  }

  private _onSidebarLayoutChange(event: CustomEvent<SidebarLayoutChangeDetail>): void {
    if (event.detail.width > 0) {
      this._sidebarWidth = event.detail.width;
    }
    this._sidebarCollapsed = event.detail.collapsed;
    this._updateLogoClearance();
  }

  private _onSidebarCollapseToggle(): void {
    this._sidebarCollapsed = !this._sidebarCollapsed;
    this._updateLogoClearance();
  }

  private async _onToggleCluster(): Promise<void> {
    this._clusterEnabled = !this._clusterEnabled;
    if (this._clusterEnabled) {
      await this._renderer.ensureClusterPluginReady(this._getPluginContext());
    }
    this._renderMapEntities();
  }

  private _onFitAll(): void {
    this._autofitPaused = false;
    this._selectedEntityId = null;
    this._renderMapEntities();
    this._fitAll(false);
  }

  private _onLayersChange(event: CustomEvent<LayersChangeDetail>): void {
    this._layers = event.detail.layers;
    this._renderer.setLayers(this._layers);
  }

  private _onViewModeChange(event: CustomEvent<ViewModeChangeDetail>): void {
    this._viewMode = event.detail.viewMode;
    this._renderer.getMap()?.setPitch?.(this._viewMode === "3D" ? 45 : 0, false, 250);
  }

  private _onManualRetry(): void {
    this._clearRetryTimer();
    if (this._renderer.isInitialized()) {
      this._renderer.destroy();
    }
    mapInitCircuitBreaker.manualReset();
    this._mapErrorMessage = null;
    this._circuitSnapshot = mapInitCircuitBreaker.getSnapshot();
    this._needsInitialFit = true;
    this._syncHostAttributes();
    void this._ensureMapInitialized("manual");
  }

  private _renderMissingKeyOverlay() {
    const peopleCount = this._snapshot.people.length;
    const zoneCount = this._snapshot.zones.length;

    return html`
      <div class="status-backdrop" data-onboarding="missing-key">
        <div class="status-card">
          <div class="status-head">
            <span class="status-icon">${renderCardIcon("pin", 20)}</span>
            <span>HA AMap Card 待配置</span>
          </div>
          <p class="status-desc">
            请在卡片编辑器中填入高德 Web 端（JS API）Key 与安全密钥（securityJsCode）。
          </p>
          <ul class="status-list">
            <li>高德控制台仅选择「Web端(JS API)」，不要选 Web 服务。</li>
            <li>私网 Tailnet / LAN 请保持 Referer 白名单为空。</li>
            <li>账号余额保持 0.00 元且不开通流量包，避免任何超额扣费。</li>
          </ul>
          <div class="status-meta">
            当前检测到 ${peopleCount} 位成员 · ${zoneCount} 个区域（预览模式）
          </div>
        </div>
      </div>
    `;
  }

  private _renderCircuitOpenOverlay() {
    const reasonText =
      this._circuitSnapshot.message ||
      this._mapErrorMessage ||
      "地图初始化异常，已暂停自动重试以保护高德月配额。";

    return html`
      <div class="status-backdrop" data-circuit-overlay="OPEN">
        <div class="status-card">
          <div class="status-head">
            <span class="status-icon error">${renderCardIcon("alert", 20)}</span>
            <span>地图加载已熔断保护</span>
          </div>
          <p class="status-desc">${reasonText}</p>
          ${this._circuitSnapshot.infocode
            ? html`<div class="status-meta">错误码：${this._circuitSnapshot.infocode}</div>`
            : nothing}
          <button
            type="button"
            class="retry-btn"
            data-action="circuit-retry"
            @click=${this._onManualRetry}
          >
            ${renderCardIcon("refresh", 16)}
            <span>重试</span>
          </button>
        </div>
      </div>
    `;
  }

  protected render() {
    const missingKey = !this._config.amap_key;
    const circuitOpen = this._circuitSnapshot.state === "OPEN";
    const showControls = !missingKey && !circuitOpen;
    const showOverview = showControls && this._layoutMode !== "compact";

    return html`
      <div class="map-slot-wrap">
        <slot name="map"></slot>
      </div>

      <div class="overlay-root">
        ${showControls
          ? html`
              <amap-controls
                .darkMode=${this._darkMode}
                .clusterEnabled=${this._clusterEnabled}
                .layers=${this._layers}
                .viewMode=${this._viewMode}
                @zoom-in=${() => this._renderer.zoomIn()}
                @zoom-out=${() => this._renderer.zoomOut()}
                @toggle-cluster=${this._onToggleCluster}
                @fit-all=${this._onFitAll}
                @layers-change=${this._onLayersChange}
                @view-mode-change=${this._onViewModeChange}
              ></amap-controls>
            `
          : nothing}

        ${showOverview
          ? html`
              <amap-overview
                .layoutMode=${this._layoutMode === "desktop" ? "desktop" : "mobile"}
                .darkMode=${this._darkMode}
                .isPanel=${this._isPanel}
                .isAdmin=${Boolean(this._hass?.user?.is_admin)}
                .snapshot=${this._snapshot}
                .activeTab=${this._activeTab}
                .selectedEntityId=${this._selectedEntityId}
                .sheetDetent=${this._sheetDetent}
                .containerHeight=${this._containerHeight}
                .navigationProvider=${this._config.navigation_provider}
                .sidebarCollapsed=${this._sidebarCollapsed}
                @tab-change=${this._onTabChange}
                @select-entity=${(e: CustomEvent<SelectEntityDetail>) =>
                  this._handleSelectEntity(e.detail.entityId)}
                @back-to-list=${this._onBackToList}
                @sheet-height-change=${this._onSheetHeightChange}
                @sheet-snap-change=${this._onSheetSnapChange}
                @sidebar-layout-change=${this._onSidebarLayoutChange}
                @sidebar-collapse-toggle=${this._onSidebarCollapseToggle}
              ></amap-overview>
            `
          : nothing}

        ${missingKey
          ? this._renderMissingKeyOverlay()
          : circuitOpen
            ? this._renderCircuitOpenOverlay()
            : nothing}
      </div>
    `;
  }
}

export function registerHaAmapCard(): void {
  if (typeof customElements !== "undefined" && !customElements.get("ha-amap-card")) {
    customElements.define("ha-amap-card", HaAmapCard);
  }

  if (typeof window !== "undefined") {
    const cards: CustomCardEntry[] = window.customCards ?? [];
    window.customCards = cards;
    if (!cards.some((entry) => entry.type === "ha-amap-card")) {
      cards.push({
        type: "ha-amap-card",
        name: "HA AMap Card",
        description: "Home Assistant 高德矢量地图卡片，适配手机底部手势抽屉与桌面浮窗",
        preview: true,
        documentationURL: "https://github.com/Gaotity/ha-amap-card",
      });
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "ha-amap-card": HaAmapCard;
  }
}
