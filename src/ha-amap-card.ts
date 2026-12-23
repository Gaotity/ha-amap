import { StoreController } from "@nanostores/lit";
import { LitElement, css, html, nothing } from "lit";
import {
  mapInitCircuitBreaker,
  type CircuitBreakerSnapshot,
  type InitTrigger,
} from "./amap/circuit-breaker";
import { GeocoderService } from "./amap/geocoder-service";
import { AmapMapRenderer, type FocusEntityParams } from "./amap/map-renderer";
import { PoiSearchService, type PoiItem } from "./amap/place-search-service";
import type { TrackAnchorDot, TrackRibbonState } from "./amap/track-layer";
import type { PluginAllowlistContext } from "./amap/plugin-allowlist";
import { RoadSnapService } from "./amap/road-snap-service";
import { AmapShadowStyleSync, HOST_GUARD_CSS } from "./amap/shadow-style-sync";
import "./components/amap-controls";
import "./components/amap-overview";
import type { LayersChangeDetail, ViewModeChangeDetail } from "./components/amap-controls";
import type { SheetHeightChangeDetail, SheetSnapChangeDetail } from "./components/amap-bottom-sheet";
import type {
  PoiSearchQueryDetail,
  PoiSearchScope,
  PlaceSelectDetail,
  SelectEntityDetail,
  SidebarLayoutChangeDetail,
  TabChangeDetail,
} from "./components/amap-overview";
import type {
  HistoryHoursChangeDetail,
  TimelineFocusPointDetail,
  TimelinePlayStateDetail,
  TimelineSampleDetail,
} from "./components/amap-timeline";
import {
  DEFAULT_CARD_TYPE,
  DEFAULT_HOURS_TO_SHOW,
  computeCardSize,
  getHaAmapCardConfigForm,
  getStubConfig,
  HA_AMAP_GRID_OPTIONS,
  normalizeConfig,
} from "./config/schema";
import { CorridorMemoryCache, type EntityPriorContext } from "./data/corridor-memory";
import { parseEntities, type ParsedEntitiesSnapshot } from "./data/entities";
import {
  fetchIntegrationConfig,
  mergeIntegrationWithCardConfig,
  type HaAmapIntegrationConfig,
} from "./data/integration-config";
import {
  buildGradientSegments,
  buildLegTrackSegments,
  computeTrackConfidenceSummary,
  extendInProgressOrigin,
  fetchEntityHistory,
  interpolateTrackAtTime,
  reassembleTrackPoints,
  resolvePrimaryLegIndex,
  type EntityHistoryResult,
  type HistoryTrackPoint,
  type HistoryTripLeg,
  type TrackConfidenceSummary,
  type ZoneActivityItem,
} from "./data/history";
import {
  deleteStorageZone,
  resolveDraftZoneColor,
  saveZoneDraft,
  type ZoneEditorDraft,
} from "./data/zones";
import { registerHaAmapCardEditor } from "./editor/ha-amap-card-editor";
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
const TABLET_WIDTH_THRESHOLD_PX = 1024;
const DEFAULT_SIDEBAR_WIDTH_PX = 306;
const LOGO_GUARD_STYLE_ATTR = "data-ha-amap-logo-guard";

export type DeviceTier = "mobile" | "tablet" | "desktop" | "compact";

const EMPTY_SNAPSHOT: ParsedEntitiesSnapshot = {
  people: [],
  devices: [],
  zones: [],
  allById: new Map(),
  hasStandaloneDevices: false,
  availableTabs: ["people", "zones"],
};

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
    _cfg: { state: true },
    _snap: { state: true },
    _dk: { state: true },
    _lm: { state: true },
    _dt: { state: true },
    _ch: { state: true },
    _tab: { state: true },
    _sel: { state: true },
    _sd: { state: true },
    _sbc: { state: true },
    _cl: { state: true },
    _ly: { state: true },
    _vm: { state: true },
    _me: { state: true },
    _hrs: { state: true },
    _hl: { state: true },
    _he: { state: true },
    _hp: { state: true },
    _za: { state: true },
    _rsLd: { state: true },
    _tCf: { state: true },
    _fKey: { state: true },
    _pbFl: { state: true },
    _pbPz: { state: true },
    _skReq: { state: true },
    _ancCnt: { state: true },
    _ga: { state: true },
    _gl: { state: true },
    _zd: { state: true },
    _zs: { state: true },
    _ze: { state: true },
    _zcd: { state: true },
    _psRes: { state: true },
    _psLd: { state: true },
    _psErr: { state: true },
    _psScope: { state: true },
    _psQ: { state: true },
    _pp: { state: true },
  };

  static styles = css`:host{display:block;position:relative;width:100%;height:100%;min-height:120px;contain:layout style;overflow:hidden;color-scheme:dark;background:var(--primary-background-color,#11131a);color:var(--primary-text-color,#e5e7eb);font-family:inherit;--amap-sb:0px;--amap-left-clear:0px;--amap-bottom-clear:0px;--cb:var(--ha-card-background,var(--card-background-color,#1c1c1c));--fg:var(--primary-text-color,#f3f4f6);--sb:var(--secondary-text-color,#9ca3af);--bd:var(--divider-color,rgba(255,255,255,.12));--bk:radial-gradient(circle at 25% 20%,rgba(3,169,244,.14),rgba(17,19,26,.92) 70%)}:host([data-theme=light]){color-scheme:light;--cb:var(--ha-card-background,var(--card-background-color,#fff));--fg:var(--primary-text-color,#1f2937);--sb:var(--secondary-text-color,#4b5563);--bd:var(--divider-color,rgba(0,0,0,.1));--bk:radial-gradient(circle at 25% 20%,rgba(3,169,244,.12),rgba(244,246,250,.94) 70%)}:host([data-panel=true]){--amap-sb:var(--view-container-inset-bottom,0px);height:calc(100% + var(--amap-sb));margin-bottom:calc(-1 * var(--amap-sb))}:host([data-ha-panel]){--amap-sb:max(var(--safe-area-inset-bottom,0px),env(safe-area-inset-bottom,0px));height:100%;margin-bottom:0}.map-slot-wrap,.overlay-root,.status-backdrop{position:absolute;inset:0}.map-slot-wrap{z-index:1}::slotted([slot=map]){width:100%;height:100%;display:block}.overlay-root{z-index:2;pointer-events:none;padding-bottom:var(--amap-sb,0px);box-sizing:border-box}.status-backdrop{z-index:6;display:flex;align-items:center;justify-content:center;padding:20px;pointer-events:auto;background:var(--bk);box-sizing:border-box}.status-card{width:min(380px,100%);padding:20px;border-radius:16px;background:var(--cb);color:var(--fg);border:1px solid var(--bd);box-shadow:0 12px 32px #00000047;display:flex;flex-direction:column;gap:12px;box-sizing:border-box}.status-head{display:flex;align-items:center;gap:10px;font-size:16px;font-weight:700}.status-icon{width:36px;height:36px;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;flex:0 0 36px;background:#03a9f429;color:var(--primary-color,#03a9f4)}.status-icon.error{background:#ef44442e;color:#ef4444}.status-desc{margin:0;font-size:13px;line-height:1.5;color:var(--sb)}.status-list{margin:0;padding-inline-start:18px;font-size:12px;line-height:1.6;color:var(--sb)}.status-meta{font-size:12px;padding:8px 10px;border-radius:10px;background:#7f7f7f1f}.retry-btn{align-self:flex-start;display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border:0;border-radius:10px;background:var(--primary-color,#03a9f4);color:#fff;font-size:13px;font-weight:600;cursor:pointer}`;

  static getConfigElement(): HTMLElement {
    registerHaAmapCardEditor();
    return document.createElement("ha-amap-card-editor");
  }

  static getConfigForm(): HaConfigForm {
    return getHaAmapCardConfigForm();
  }

  static getStubConfig(): HaAmapCardConfig {
    return getStubConfig();
  }

  layout?: string;

  private _rc: HaAmapCardConfig = { type: DEFAULT_CARD_TYPE };
  private _ic: HaAmapIntegrationConfig | null = null;
  private _if = false;
  private _il = false;
  private _cfg: ResolvedHaAmapCardConfig = normalizeConfig({ type: DEFAULT_CARD_TYPE });
  private _snap: ParsedEntitiesSnapshot = EMPTY_SNAPSHOT;
  private _dk = true;
  private _lm: CameraLayoutMode = "mobile";
  private _dt: DeviceTier = "mobile";
  private _pn = true;
  private _cw = 0;
  private _ch = 0;
  private _tab: TabId = "people";
  private _sel: string | null = null;
  private _sd: SheetDetent = "half";
  private _svh = 0;
  private _shh = 0;
  private _sbw = DEFAULT_SIDEBAR_WIDTH_PX;
  private _sbh = 0;
  private _sbc = false;
  private _cl = true;
  private _ly: LayerVisibility = { satellite: false, road_net: false, traffic: false };
  private _vm: ViewMode = "2D";
  private readonly _csCtrl = new StoreController(this, mapInitCircuitBreaker.store);
  private get _cs(): CircuitBreakerSnapshot {
    return this._csCtrl.value;
  }
  private _me: string | null = null;
  private _hrs = DEFAULT_HOURS_TO_SHOW;
  private _hl = false;
  private _he: string | null = null;
  private _hRes: EntityHistoryResult | null = null;
  private _hp: HistoryTrackPoint[] = [];
  private _rp: HistoryTrackPoint[] = [];
  private _rl: HistoryTripLeg[] = [];
  private _sl: HistoryTripLeg[] | null = null;
  private _rsLd = false;
  private _tCf: TrackConfidenceSummary | null = null;
  private _fLeg: number | null = null;
  private _fKey: string | null = null;
  private _actLg: number | null = null;
  private _pTs: number | null = null;
  private _pPt: [number, number] | null = null;
  private _segTs: number[] = [];
  private _pbBk = -2;
  private _pbPl = false;
  private _pbFl = true;
  private _pbPz = false;
  private _pbZm = 12;
  private _pTz: number | undefined = undefined;
  private _uz = false;
  private _skReq: { seq: number; timestampMs: number } | null = null;
  private _skSeq = 0;
  private _ancCnt = 0;
  private _za: ZoneActivityItem[] = [];
  private _ga: Record<string, string> = {};
  private _gl = false;
  private _zd: ZoneEditorDraft | null = null;
  private _zKey = "";
  private _zs = false;
  private _ze: string | null = null;
  private _zcd = false;
  private _pSel: string | null = null;
  private _psRes: PoiItem[] = [];
  private _psLd = false;
  private _psErr: string | null = null;
  private _psScope: PoiSearchScope | null = null;
  private _psQ = "";
  private _pp: PoiItem | null = null;
  private _lpn = "";

  private _hs?: HomeAssistant;
  private _lh: HTMLElement | null = null;
  private _ro?: ResizeObserver;
  private _rn: AmapMapRenderer;
  private readonly _geo = new GeocoderService();
  private readonly _ps = new PoiSearchService();
  private readonly _rs = new RoadSnapService();
  private readonly _cm = new CorridorMemoryCache();
  private readonly _ss = new AmapShadowStyleSync();
  private _afp = false;
  private _nif = true;
  private _clr = false;
  private _los = "";
  private _aks = "";
  private _iif: Promise<void> | null = null;
  private _rtm?: number;
  private _wo = false;
  private _hSeq = 0;
  private _gSeq = 0;
  private _gKeys = new Map<string, string>();

  constructor() {
    super();
    this._rn = new AmapMapRenderer(
      {
        onSelectEntity: (entityId) => this._selEnt(entityId),
        onCircuitStateChange: () => {
          this._sync();
        },
        onMapReady: () => {
          this._ss.syncNow();
          this._me = null;
          this._clr = false;
          this._rm();
          this._aFit(true);
          if (this._sel && this._hp.length >= 2 && this._snap.allById.get(this._sel)?.domain !== "zone") {
            this._ut(false);
            if (this._cfg.enable_road_snap && !this._sl && this._rl.length > 0 && !this._rsLd) {
              void this._rsRun(this._sel, this._hSeq);
            }
          }
          if (this._cfg.enable_geocoder) {
            void this._runGeo();
          }
          if (this._zd) {
            void this._sZd();
          }
          if (this._pp) {
            this._rn.setPickedPlace(this._pp, this._dk);
          }
        },
        onMapError: (error) => {
          this._me = error.message;
        },
        onContextLost: () => {
          this._clr = true;
        },
        onUserPan: () => {
          this._pFl();
        },
        onUserZoom: () => {
          this._uz = true;
        },
        onTrackAnchorClick: (pt) => {
          this._skReq = { seq: ++this._skSeq, timestampMs: pt.timestampMs };
        },
        onZoneDraftGeometryChange: ({ gcjLng, gcjLat, radius }) => {
          if (!this._zd) {
            return;
          }
          this._zd = { ...this._zd, gcjLng, gcjLat, radius };
        },
      },
      mapInitCircuitBreaker,
    );
  }

  get hass(): HomeAssistant | undefined {
    return this._hs;
  }

  set hass(value: HomeAssistant | undefined) {
    const reconnected = this._wo && value?.connected !== false;
    this._wo = value?.connected === false;
    this._hs = value;
    const nextDark = this._isDk(value);
    const themeChanged = nextDark !== this._dk;
    this._dk = nextDark;

    this._refEnt();

    if (!this._rc.amap_key && !this._if && !this._il && value?.callWS && value.connected !== false) {
      void this._hyd(value);
    }

    if (reconnected) {
      if (!this._rc.amap_key && !this._cfg.amap_key && !this._il && value?.callWS) {
        this._if = false;
        void this._hyd(value);
      }
      if (!this._rn.isInitialized() && this._ci() && this._cs.state !== "OPEN") {
        void this._im("online");
      }
    }

    if (themeChanged) {
      this._thm();
      this._rm();
      this._trkRef();
    }
    this._sync();
  }

  setConfig(rawConfig: HaAmapCardConfig): void {
    this._rc = rawConfig && typeof rawConfig === "object" ? { ...rawConfig } : { type: DEFAULT_CARD_TYPE };
    this._apCfg(normalizeConfig(mergeIntegrationWithCardConfig(this._ic, this._rc)));
  }

  private async _hyd(hass: HomeAssistant): Promise<void> {
    this._il = true;
    try {
      const cfg = await fetchIntegrationConfig(hass);
      this._if = true;
      this._ic = cfg;
      if (!cfg?.configured || !this.isConnected || this._rc.amap_key) {
        return;
      }
      this._apCfg(normalizeConfig(mergeIntegrationWithCardConfig(cfg, this._rc)));
    } finally {
      this._il = false;
      this.requestUpdate();
    }
  }

  private _apCfg(resolved: ResolvedHaAmapCardConfig): void {
    const prevKeySignature = this._aks;
    const prevHours = this._cfg.hours_to_show;
    const prevEntitiesSig = JSON.stringify(this._cfg.entities);
    const prevEnableGeocoder = this._cfg.enable_geocoder;
    const prevGridMeters = this._cfg.geocoder_grid_meters;
    const nextKeySignature = `${resolved.amap_key}|${resolved.security_js_code}|${resolved.service_host ?? ""}`;

    this._cfg = resolved;
    this._tab = resolved.default_tab;
    this._sd = resolved.default_sheet_snap;
    this._ly = { ...resolved.default_layers };
    this._cl = resolved.cluster_markers;
    this._vm = resolved.view_mode;
    this._hrs = resolved.hours_to_show;
    this._dk = this._isDk(this._hs);
    this._aks = nextKeySignature;
    this._geo.configure({ dailyCap: resolved.geocoder_daily_cap });
    this._rs.configure({ dailyCap: resolved.road_snap_daily_cap });

    if (!resolved.enable_road_snap) {
      this._rs.clearPending();
      this._sl = null;
      this._rsLd = false;
      this._tCf = null;
      if (this._rl.length > 0) {
        this._hp = reassembleTrackPoints(this._rl, this._rp);
        this._sp();
        this._ut(false);
      }
    }

    if (!resolved.enable_geocoder) {
      this._rstGeo();
    } else if (!prevEnableGeocoder || prevGridMeters !== resolved.geocoder_grid_meters) {
      this._gKeys.clear();
    }
    if (!resolved.enable_zone_edit && this._zd) {
      this._cZd(true);
    }

    this._refEnt();
    this._sync();

    if (this._hrs <= 0) {
      this._clh();
    } else if (
      this._sel &&
      (prevHours !== resolved.hours_to_show || prevEntitiesSig !== JSON.stringify(resolved.entities))
    ) {
      void this._lh2(this._sel);
    }

    if (!resolved.amap_key) {
      this._clh();
      if (this._rn.isInitialized()) {
        this._rn.destroy();
      }
      return;
    }

    if (this.isConnected && prevKeySignature !== nextKeySignature && this._ci()) {
      if (this._rn.isInitialized()) this._rn.destroy();
      this._nif = true;
      void this._im("mount");
    } else if (this._rn.isInitialized()) {
      this._thm();
      this._rn.setLayers(this._ly);
      this._rn.getMap()?.setPitch?.(this._vm === "3D" ? 45 : 0, false, 250);
      this._rm();
    } else if (this._iif) {
      this._thm();
      this._rn.setLayers(this._ly);
    }
  }

  getGridOptions(): LovelaceGridOptions {
    return { ...HA_AMAP_GRID_OPTIONS };
  }

  getCardSize(): number {
    return computeCardSize(this._cfg);
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._mkLight();
    this._ss.attach(this);
    window.addEventListener("online", this._onOn);
    document.addEventListener("visibilitychange", this._onVis);
    this._startRo();
    this._sync();

    if (this._ci() && !this._rn.isInitialized()) {
      void this._im("mount");
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._ro?.disconnect();
    this._ro = undefined;
    window.removeEventListener("online", this._onOn);
    document.removeEventListener("visibilitychange", this._onVis);
    this._clrRt();
    this._clh();
    this._gSeq += 1;
    this._geo.clearPending();
    this._psSeq += 1;
    this._ps.clearPending();
    this._rs.clearPending();
    this._ss.detach();
    this._iif = null;
    this._rn.destroy();
  }

  private _clrRt(): void {
    if (this._rtm !== undefined) {
      window.clearTimeout(this._rtm);
      this._rtm = undefined;
    }
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("layout")) {
      this._updLay(this._cw, this._ch);
    }
    this._sync();
  }

  private _isDk(hass?: HomeAssistant): boolean {
    if (this._cfg.theme_mode === "dark") {
      return true;
    }
    if (this._cfg.theme_mode === "light") {
      return false;
    }
    return Boolean(hass?.themes?.darkMode ?? false);
  }

  private _isPan(height: number): boolean {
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

  private _pCtx(): PluginAllowlistContext {
    return {
      enableGeocoder: this._cfg.enable_geocoder,
      enableZoneEdit: this._cfg.enable_zone_edit,
      isAdmin: Boolean(this._hs?.user?.is_admin),
      enableRoadSnap: this._cfg.enable_road_snap,
    };
  }

  private _mkLight(): void {
    const existingStyle = this.querySelector(`:scope > style[${LOGO_GUARD_STYLE_ATTR}]`);
    if (existingStyle instanceof HTMLStyleElement) {
      if (existingStyle.textContent !== HOST_GUARD_CSS) {
        existingStyle.textContent = HOST_GUARD_CSS;
      }
    } else {
      const style = document.createElement("style");
      style.setAttribute(LOGO_GUARD_STYLE_ATTR, "true");
      style.textContent = HOST_GUARD_CSS;
      this.appendChild(style);
    }

    const existingHost = this.querySelector(":scope > .amap-light-host");
    if (existingHost instanceof HTMLElement) {
      this._lh = existingHost;
    } else {
      const host = document.createElement("div");
      host.setAttribute("slot", "map");
      host.className = "amap-light-host";
      host.style.cssText =
        "width:100%;height:100%;position:relative;display:block;touch-action:none;";
      this.appendChild(host);
      this._lh = host;
    }
  }

  private _onOn = (): void => {
    if (this._cs.state !== "OPEN" && !this._rn.isInitialized() && this._ci()) {
      void this._im("online");
    }
  };

  private _onVis = (): void => {
    if (document.visibilityState !== "visible") return;
    if (this._cs.state !== "OPEN" && (this._clr || !this._rn.isInitialized()) && this._ci()) {
      this._clr = false;
      void this._im("visibility");
    }
  };

  private _startRo(): void {
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    this._ro?.disconnect();
    this._ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      const width = Math.round(entry?.contentRect.width ?? this.clientWidth);
      const height = Math.round(entry?.contentRect.height ?? this.clientHeight);
      this._onRsz(width, height);
    });
    this._ro.observe(this);

    const rect = this.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      this._onRsz(Math.round(rect.width), Math.round(rect.height));
    }
  }

  private _onRsz(width: number, height: number): void {
    const wasZero = this._cw <= 0 || this._ch <= 0;
    this._cw = width;
    this._ch = height;

    if (width <= 0 || height <= 0) {
      return;
    }

    this._updLay(width, height);

    if (this._rn.isInitialized()) {
      this._rn.resize();
      if (wasZero) this._aFit(true);
      return;
    }

    if (this._ci() && mapInitCircuitBreaker.getState() !== "OPEN") {
      void this._im(wasZero ? "resize" : "mount");
    }
  }

  private _updLay(width: number, height: number): void {
    const isPanel = this._isPan(height);
    this._pn = isPanel;

    if (!isPanel && height > 0 && height < COMPACT_HEIGHT_THRESHOLD_PX) {
      this._lm = "compact";
      if (this._zd) {
        this._cZd(false);
      }
    } else if (width > MOBILE_WIDTH_THRESHOLD_PX) {
      this._lm = "desktop";
    } else {
      this._lm = "mobile";
    }

    this._dt =
      this._lm === "compact"
        ? "compact"
        : this._lm === "mobile"
          ? "mobile"
          : width <= TABLET_WIDTH_THRESHOLD_PX
            ? "tablet"
            : "desktop";

    if (height > 0) {
      this._shh = Math.round(height * 0.5);
      if (this._svh === 0) {
        this._svh = this._shh;
      }
    }

    this._updLogo();
    this._sync();
  }

  private _updLogo(): void {
    let leftClear = 0;
    let bottomClear = 0;

    if (this._lm === "mobile") {
      const half = this._shh || Math.round(this._ch * 0.5);
      const visible = this._svh || half;
      bottomClear = Math.min(visible, half) + 6;
    } else if (this._lm === "desktop") {
      const ov = this.renderRoot?.querySelector(".overlay-root");
      const sb = ov ? Math.round(parseFloat(getComputedStyle(ov).paddingBottom) || 0) : 0;
      bottomClear = 8 + sb;
      const overlapsBottom =
        !this._sbc && this._sbh > 0 && this._ch > 0 && this._sbh + 24 >= this._ch - 52 - sb;
      leftClear = overlapsBottom ? this._sbw + 20 : 8;
    } else {
      bottomClear = 4;
      leftClear = 4;
    }

    this.style.setProperty("--amap-left-clear", `${Math.max(0, Math.round(leftClear))}px`);
    this.style.setProperty("--amap-bottom-clear", `${Math.max(0, Math.round(bottomClear))}px`);
  }

  private _sync(): void {
    this.setAttribute("data-layout-mode", this._lm);
    this.setAttribute("data-device-tier", this._dt);
    this.setAttribute("data-circuit-state", this._cs.state);
    this.setAttribute("data-tab", this._tab);
    this.setAttribute(
      "data-detent",
      this._lm === "mobile" ? this._sd : "none",
    );
    this.setAttribute("data-theme", this._dk ? "dark" : "light");
    this.setAttribute("data-panel", String(this._pn));
  }

  private _refEnt(): void {
    if (!this._hs) {
      this._snap = EMPTY_SNAPSHOT;
      return;
    }

    const nextSnapshot = parseEntities(this._hs, this._cfg);
    this._snap = nextSnapshot;

    if (!nextSnapshot.availableTabs.includes(this._tab)) {
      this._tab = nextSnapshot.availableTabs[0] ?? "people";
    }
    if (this._sel && !nextSnapshot.allById.has(this._sel)) {
      this._sel = null;
      this._clh();
    }
    if (this._pSel && nextSnapshot.allById.has(this._pSel)) {
      const createdId = this._pSel;
      this._pSel = null;
      this._selEnt(createdId);
    }
    if (this._zd?.entityId && !nextSnapshot.allById.has(this._zd.entityId)) {
      this._cZd(false);
    }
    if ((!this._hs?.user?.is_admin || !this._cfg.enable_zone_edit) && this._zd) {
      this._cZd(false);
    }

    const nextSig = buildOverlaySignature(nextSnapshot);
    if (nextSig !== this._los) {
      this._los = nextSig;
      this._rm();
      if (this._rn.isInitialized()) this._aFit(true);
    }

    if (this._cfg.enable_geocoder) {
      void this._runGeo();
    }
  }

  private _im(trigger: InitTrigger): Promise<void> {
    if (!this._cfg.amap_key || !this._lh) {
      return Promise.resolve();
    }
    if (this._rn.isInitialized() && !this._clr) {
      return Promise.resolve();
    }
    if (this._iif) {
      return this._iif;
    }

    if (this._cs.state === "OPEN") {
      this._sync();
      return Promise.resolve();
    }

    const activeStyle = this._dk
      ? this._cfg.dark_map_style
      : this._cfg.light_map_style;

    const runInit = async (): Promise<void> => {
      try {
        if (!this._lh) {
          return;
        }
        const initialized = await this._rn.init({
          lightHost: this._lh,
          amapKey: this._cfg.amap_key,
          securityJsCode: this._cfg.security_js_code,
          serviceHost: this._cfg.service_host,
          mapStyle: activeStyle,
          viewMode: this._vm,
          zoom: this._cfg.default_zoom,
          layers: this._ly,
          clusterMarkers: this._cl,
          pluginContext: this._pCtx(),
          trigger,
        });

        this._sync();

        if (initialized && this.isConnected) {
          this._ss.syncNow();
          this._clrRt();
          this._thm();
          this._rn.setLayers(this._ly);
          if (this._vm === "3D") {
            this._rn.getMap()?.setPitch?.(45, false, 0);
          }
          this._rm();
          if (this._zd) {
            void this._sZd();
          }
          if (this._pp) {
            this._rn.setPickedPlace(this._pp, this._dk);
          }
          this._aFit(true);
        } else if (
          !initialized &&
          this.isConnected &&
          this._cfg.amap_key &&
          this._cs.state === "CLOSED" &&
          this._rtm === undefined
        ) {
          this._rtm = window.setTimeout(() => {
            this._rtm = undefined;
            if (this.isConnected && mapInitCircuitBreaker.getState() === "CLOSED") {
              void this._im("retry");
            }
          }, 80);
        }
      } finally {
        if (this._iif === promise) {
          this._iif = null;
        }
      }
    };

    const promise = runInit();
    this._iif = promise;
    return promise;
  }

  private _rm(): void {
    if (!this._rn.isInitialized()) {
      return;
    }
    this._rn.renderEntities({
      snapshot: this._snap,
      activeTab: this._tab,
      selectedEntityId: this._sel,
      editingZoneEntityId: this._zd?.entityId ?? null,
      config: {
        show_zone_radius: this._cfg.show_zone_radius,
        cluster_markers: this._cl,
        theme_mode: this._cfg.theme_mode,
      },
      isDark: this._dk,
    });
  }

  private _fit(immediately: boolean): void {
    if (!this._rn.isInitialized()) {
      return;
    }
    this._rn.fitAll({
      snapshot: this._snap,
      activeTab: this._tab,
      layoutMode: this._lm,
      halfHeight: this._shh || Math.round(this._ch * 0.5),
      sidebarWidth: this._sbw,
      sidebarCollapsed: this._sbc,
      fitZones: this._tab === "zones" || this._cfg.fit_zones,
      immediately,
    });
  }

  private _thm(): void {
    this._rn.setTheme(this._dk, this._cfg.dark_map_style, this._cfg.light_map_style);
    if (this._zd) {
      void this._sZd();
    }
    if (this._pp) {
      this._rn.setPickedPlace(this._pp, this._dk);
    }
  }

  private _ci(): boolean {
    return Boolean(this._cfg.amap_key && this._cw > 0 && this._ch > 0 && this._hs?.connected !== false);
  }

  private _canZE(): boolean {
    return Boolean(this._hs?.user?.is_admin && this._cfg.enable_zone_edit && this._lm !== "compact");
  }

  private _mobHalf(): void {
    if (this._lm === "mobile") {
      this._sd = "half";
      this._svh = this._shh || Math.round(this._ch * 0.5);
      this._updLogo();
    }
  }

  private _aFit(imm: boolean): void {
    if (this._nif && this._cfg.auto_fit && !this._afp) {
      this._nif = false;
      this._fit(imm);
    }
  }

  private _trkRef(): void {
    if (this._sel && this._hp.length >= 2 && this._snap.allById.get(this._sel)?.domain !== "zone") {
      this._ut(false);
    }
  }

  private _fO(sidebarWidth = this._sbw): FocusEntityParams {
    const halfHeight = this._shh || Math.round(this._ch * 0.5);
    return {
      layoutMode: this._lm,
      sheetVisibleHeight: this._lm === "mobile" ? halfHeight : this._svh,
      halfHeight,
      sidebarWidth,
      sidebarCollapsed: this._sbc,
    };
  }

  private _pFl(): void {
    if (this._pbPl && this._pbFl && !this._pbPz) {
      this._pbPz = true;
    }
  }

  private _pPts(): Array<[number, number]> {
    const legs = this._al();
    let leg = this._fLeg !== null ? legs.find((l) => l.index === this._fLeg) : null;
    if (!leg && legs.length > 0) {
      leg =
        this._pTs !== null
          ? (legs.find((l) => this._pTs! >= l.startMs && this._pTs! <= l.endMs) ?? legs[legs.length - 1]!)
          : legs[legs.length - 1]!;
    }
    return (leg ? leg.points : this._hp).map((p) => [p.gcjLng, p.gcjLat]);
  }

  private _selEnt(entityId: string): void {
    if (this._lm === "compact") {
      this.dispatchEvent(
        new CustomEvent("hass-more-info", {
          detail: { entityId },
          bubbles: true,
          composed: true,
        }),
      );
      return;
    }

    this._sel = entityId;
    this._afp = true;
    if (this._zd) this._cZd(false);
    if (this._sbc) this._sbc = false;
    this._mobHalf();
    this._rm();
    this._sync();

    const entity = this._snap.allById.get(entityId);
    if (entity && entity.hasLocation) {
      this._rn.focusEntity(entity, this._fO());
    }

    void this._lh2(entityId);
  }

  private _al(): HistoryTripLeg[] {
    return this._cfg.enable_road_snap && this._sl ? this._sl : this._rl;
  }

  private _buildSegs() {
    const legs = this._al();
    return legs.length > 0
      ? buildLegTrackSegments(legs, {
          isDark: this._dk,
          focusedLegIndex: this._fLeg,
          activeTimestampMs: this._pTs,
        })
      : buildGradientSegments(this._hp, { isDark: this._dk });
  }

  private _va(): TrackAnchorDot[] {
    const activeLegs = this._al();
    if (activeLegs.length === 0) {
      return [];
    }
    if (this._fLeg !== null) {
      const activeLeg = activeLegs.find((al) => al.index === this._fLeg);
      const rawLeg = activeLeg
        ? this._rl.find((l) => l.startMs === activeLeg.startMs && l.endMs === activeLeg.endMs)
        : undefined;
      if (!activeLeg || !rawLeg) {
        return [];
      }
      const inLeg = this._rp.filter(
        (p) => p.timestampMs >= rawLeg.startMs - 1000 && p.timestampMs <= rawLeg.endMs + 1000,
      );
      const pts = inLeg.length > 0 ? inLeg : (rawLeg.anchors ?? rawLeg.points);
      return pts.map((point) => ({ point, primary: true, legIndex: activeLeg.index }));
    }
    const legs = this._rl.filter((leg) =>
      activeLegs.some((al) => al.startMs === leg.startMs && al.endMs === leg.endMs),
    );
    if (legs.length === 0) {
      return [];
    }
    const { primaryIdx, dimOthers } = resolvePrimaryLegIndex(legs, this._fLeg, this._pTs);
    const out: TrackAnchorDot[] = [];
    for (let i = 0; i < legs.length; i += 1) {
      const leg = legs[i]!;
      const primary = !dimOthers || i === primaryIdx;
      const legIndex = activeLegs.find((al) => al.startMs === leg.startMs && al.endMs === leg.endMs)!.index;
      for (const point of leg.anchors ?? leg.points) {
        out.push({ point, primary, legIndex });
      }
    }
    return out;
  }

  private _calcBk(ts: number | null): number {
    if (ts === null) {
      return -1;
    }
    let c = 0;
    for (const t of this._segTs) {
      if (t < ts) c += 2;
      else if (t === ts) c += 1;
    }
    return c;
  }

  private _rbState(): TrackRibbonState {
    return {
      legs: this._al(),
      points: this._hp,
      isDark: this._dk,
      focusedLegIndex: this._fLeg,
      activeTimestampMs: this._pTs,
    };
  }

  private _ut(styleOnly: boolean): void {
    const segs = this._buildSegs();
    const ribbon = this._rbState();
    if (styleOnly) {
      this._rn.updateTrackStyles(segs, ribbon);
    } else {
      this._segTs = [...segs.map((s) => s.startMs), ...this._al().flatMap((l) => [l.startMs, l.endMs])];
      this._pbBk = this._calcBk(this._pTs);
      this._actLg = this._ai();
      const anchors = this._va();
      this._ancCnt = anchors.length;
      this._rn.setTrack(segs, anchors, this._dk, ribbon);
    }
  }

  private _ai(): number | null {
    const legs = this._al();
    if (legs.length === 0 || (this._fLeg === null && this._pTs === null)) {
      return null;
    }
    return legs[resolvePrimaryLegIndex(legs, this._fLeg, this._pTs).primaryIdx]?.index ?? null;
  }

  private _te(entityId: string, prior: EntityPriorContext | null): boolean {
    const entity = this._snap.allById.get(entityId);
    if (!this._hRes || !entity || !prior?.entityEntries?.length) {
      return false;
    }
    const ext = extendInProgressOrigin({
      base: this._hRes,
      priorEntityEntries: prior.entityEntries,
      entity,
      zones: this._snap.zones,
      isDark: this._dk,
    });
    if (!ext) {
      return false;
    }
    this._hRes = ext;
    this._rp = ext.points;
    this._rl = ext.legs;
    this._za = ext.zoneActivity;
    this._hp = reassembleTrackPoints(this._rl, this._rp);
    this._sp();
    this._ut(false);
    return true;
  }

  private _sp(): void {
    if (this._pTs === null || this._hp.length < 2) {
      return;
    }
    const s = interpolateTrackAtTime(this._hp, this._pTs);
    this._pPt = s ? [s.gcjLng, s.gcjLat] : null;
    this._rn.setPlaybackPoint(s, {
      label: s?.zoneLabel ?? s?.state ?? undefined,
      isDark: this._dk,
    });
  }

  private async _rsRun(
    entityId: string,
    seq: number,
    priorPromise?: Promise<EntityPriorContext> | null,
  ): Promise<void> {
    const amap = this._rn.getAmapNamespace();
    if (!amap || !this._cfg.enable_road_snap || this._rl.length === 0) {
      return;
    }
    this._rsLd = true;
    try {
      const entity = this._snap.allById.get(entityId);
      const p =
        priorPromise ??
        (entity ? this._cm.getPriorContext({ hass: this._hs, entity, nowMs: Date.now() }) : null);
      let prior: EntityPriorContext | null = null;
      if (p) {
        let timer: number | undefined;
        prior = await Promise.race([
          p.catch(() => null),
          new Promise<null>((r) => {
            timer = window.setTimeout(() => r(null), 900);
          }),
        ]).finally(() => {
          if (timer !== undefined) {
            window.clearTimeout(timer);
          }
        });
      }
      if (seq !== this._hSeq || !this.isConnected || this._sel !== entityId) {
        return;
      }
      this._te(entityId, prior);
      const snapped = await this._rs.snapLegs({
        legs: this._rl,
        enableRoadSnap: true,
        amap,
        trackerEntries: prior?.trackerEntries,
        historicalSamples: prior?.historicalSamples,
        coordType: entity?.coordType,
        amapKey: this._cfg.amap_key,
        serviceHost: this._cfg.service_host,
      });
      if (seq !== this._hSeq || !this.isConnected || this._sel !== entityId) {
        return;
      }
      this._sl = snapped;
      if (this._cfg.enable_road_snap) {
        const summary = computeTrackConfidenceSummary(snapped);
        const diag = this._rs.getLastDiagnostic();
        this._tCf = summary ?? (diag ? { overallPct: 0, verifiedPct: 0, simulatedPct: 0, historyAssisted: false, fallbackReason: diag } : null);
        this._hp = reassembleTrackPoints(snapped, this._rp);
        this._sp();
        this._ut(false);
      }
    } finally {
      if (seq === this._hSeq) {
        this._rsLd = false;
      }
    }
  }

  private _clh(bumpSeq = true, error: string | null = null): void {
    if (bumpSeq) {
      this._hSeq += 1;
    }
    this._rs.clearPending();
    this._hl = false;
    this._he = error;
    this._hRes = null;
    this._hp = [];
    this._rp = [];
    this._rl = [];
    this._sl = null;
    this._rsLd = false;
    this._tCf = null;
    this._fLeg = null;
    this._fKey = null;
    this._actLg = null;
    this._pTs = null;
    this._pPt = null;
    this._segTs = [];
    this._pbBk = -2;
    this._pbPl = false;
    this._pbPz = false;
    this._pTz = undefined;
    this._uz = false;
    this._skReq = null;
    this._ancCnt = 0;
    this._za = [];
    this._rn.clearTrack();
  }

  private async _lh2(entityId: string): Promise<void> {
    const seq = ++this._hSeq;
    const entity = this._snap.allById.get(entityId);
    if (!entity || this._hrs <= 0 || !this._hs?.callWS) {
      this._clh(false);
      return;
    }

    this._clh(false);
    this._hl = true;

    try {
      const histPromise = fetchEntityHistory({
        hass: this._hs,
        entity,
        zones: this._snap.zones,
        hoursToShow: this._hrs,
        isDark: this._dk,
      });
      const res = await histPromise;
      if (seq !== this._hSeq || !this.isConnected || this._sel !== entityId) {
        return;
      }
      this._hl = false;
      this._hRes = res;
      this._rp = res.points;
      this._rl = res.legs;
      this._hp = reassembleTrackPoints(res.legs, res.points);
      this._za = res.zoneActivity;
      if (entity.domain === "zone") {
        this._rn.clearTrack();
      } else {
        this._ut(false);
        // Load prior context only after history returns and only for legs or an off-zone start.
        const needPrior =
          res.legs.length > 0 || (res.points.length > 0 && !res.points[0]!.zoneId);
        const priorPromise = needPrior
          ? this._cm.getPriorContext({ hass: this._hs, entity, nowMs: Date.now() })
          : null;
        if (this._cfg.enable_road_snap && res.legs.length > 0 && this._rn.getAmapNamespace()) {
          void this._rsRun(entityId, seq, priorPromise);
        } else if (priorPromise) {
          void priorPromise
            .then((prior) => {
              if (seq !== this._hSeq || !this.isConnected || this._sel !== entityId) {
                return;
              }
              const extended = this._te(entityId, prior);
              if (extended && this._cfg.enable_road_snap && this._rl.length > 0 && this._rn.getAmapNamespace()) {
                void this._rsRun(entityId, seq, Promise.resolve(prior));
              }
            })
            .catch(() => {});
        }
      }
    } catch (error) {
      if (seq !== this._hSeq || !this.isConnected || this._sel !== entityId) {
        return;
      }
      this._clh(false, error instanceof Error ? error.message : "历史轨迹加载失败");
    }
  }

  private _onHrs(event: CustomEvent<HistoryHoursChangeDetail>): void {
    const hours = event.detail.hours;
    if (!Number.isFinite(hours)) {
      return;
    }
    this._hrs = Math.max(0, hours);
    if (this._hrs <= 0) {
      this._clh();
      return;
    }
    if (this._sel) {
      void this._lh2(this._sel);
    }
  }

  private _startPb(sample?: [number, number] | null, targetZoom?: number): void {
    const pts = this._pPts();
    const init = sample ?? pts[0] ?? null;
    if (init) {
      this._pbZm = this._rn.startPlaybackFollow(
        pts.length ? pts : [init],
        init,
        this._fO(),
        this._uz,
        this._uz ? undefined : targetZoom,
      );
    }
  }

  private _onPs(event: CustomEvent<TimelinePlayStateDetail>): void {
    const { playing, sample, targetZoom } = event.detail;
    this._pbPl = playing;
    this._pTz = targetZoom;
    this._rn.setPlaybackActive(playing);
    if (playing) {
      this._pbPz = false;
      if (this._pbFl) this._startPb(sample ? [sample.gcjLng, sample.gcjLat] : null, this._pTz);
    }
  }

  private _onFt(): void {
    if (this._pbPz) {
      this._pbPz = false;
      this._pbFl = true;
      this._startPb(this._pPt, this._pTz);
      return;
    }
    if (!this._pbFl) {
      this._uz = false;
      this._pbFl = true;
      this._pbPz = false;
      if (this._pbPl && this._pPt) {
        this._startPb(this._pPt, this._pTz);
      }
      return;
    }
    this._pbFl = false;
    this._pbPz = false;
  }

  private _onSample(event: CustomEvent<TimelineSampleDetail>): void {
    if (this._snap.allById.get(this._sel ?? "")?.domain === "zone") {
      this._rn.setPlaybackPoint(null);
      return;
    }
    const s = event.detail.sample;
    this._pTs = s ? s.timestampMs : null;
    this._pPt = s ? [s.gcjLng, s.gcjLat] : null;
    this._pTz = event.detail.targetZoom;
    // Update playback state before follow so synchronous map renders draw the current puck once.
    this._rn.setPlaybackPoint(s, {
      label: s?.zoneLabel ?? s?.state ?? undefined,
      isDark: this._dk,
    });
    const bk = this._calcBk(this._pTs);
    if (this._al().length > 0 && bk !== this._pbBk) {
      this._pbBk = bk;
      this._ut(true);
    }
    const nextLeg = this._ai();
    if (nextLeg !== this._actLg) {
      this._actLg = nextLeg;
      this._rn.setActiveTrackLeg(nextLeg);
    }
    if (this._pbPl && this._pbFl && !this._pbPz && s) {
      this._rn.followPlaybackSample(
        [s.gcjLng, s.gcjLat],
        event.detail.lookAhead ?? null,
        this._pbZm,
        {
          ...this._fO(),
          smooth: true,
          frameDtMs: event.detail.frameDtMs,
          dynamicZoom: this._uz ? undefined : event.detail.targetZoom,
          trackSwapped: event.detail.trackSwapped,
        },
      );
    }
  }

  private _onRstFocus(): void {
    this._uz = false;
    this._rn.setPlaybackActive(false);
    if (this._fLeg === null && this._fKey === null && this._pTs === null) {
      return;
    }
    const legChanged = this._fLeg !== null;
    this._fLeg = null;
    this._fKey = null;
    this._pTs = null;
    this._actLg = null;
    this._rn.setActiveTrackLeg(null);
    if (this._al().length > 0) {
      this._ut(!legChanged);
    }
  }

  private _onFocusPt(event: CustomEvent<TimelineFocusPointDetail>): void {
    const sel = this._sel ? this._snap.allById.get(this._sel) : undefined;
    if (!sel) {
      return;
    }
    const { item } = event.detail;
    const legs = this._al();
    if (item.zoneId === null && legs.length >= 1) {
      if (this._fKey === item.key) {
        this._fLeg = null;
        this._fKey = null;
        this._pTs = null;
        this._ut(false);
        return;
      }
      let best: HistoryTripLeg | null = null;
      let bestOverlap = 0;
      for (const leg of legs) {
        const overlap = Math.max(0, Math.min(leg.endMs, item.endMs) - Math.max(leg.startMs, item.startMs));
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          best = leg;
        }
      }
      if (best) {
        this._fLeg = best.index;
        this._fKey = item.key;
        this._pTs = null;
        this._ut(false);
        this._rn.fitTrackLeg(best.index, this._fO(this._dt === "tablet" ? 346 : 374));
        return;
      }
    }
    if (this._fLeg !== null || this._fKey !== null) {
      this._fLeg = null;
      this._fKey = null;
      this._ut(false);
    }
    this._rn.focusEntity(
      { ...sel, hasLocation: true, gcjLng: event.detail.gcjLng, gcjLat: event.detail.gcjLat },
      this._fO(),
    );
  }

  private _rstGeo(): void {
    this._gSeq += 1;
    this._geo.clearPending();
    this._gKeys.clear();
    if (Object.keys(this._ga).length > 0) {
      this._ga = {};
    }
    this._gl = false;
  }

  private async _runGeo(): Promise<void> {
    if (!this._cfg.enable_geocoder) {
      return;
    }
    const seq = this._gSeq;
    const amap = this._rn.getAmapNamespace();
    const gm = this._cfg.geocoder_grid_meters;
    this._gl = this._geo.getBudgetStatus().locked;

    let pruned = false;
    const nextMap = { ...this._ga };

    for (const ent of [...this._snap.people, ...this._snap.devices]) {
      if (!ent.hasLocation || ent.gcjLng === null || ent.gcjLat === null) {
        continue;
      }
      if (ent.currentZoneId !== null) {
        if (ent.entityId in nextMap) {
          delete nextMap[ent.entityId];
          pruned = true;
        }
        this._gKeys.delete(ent.entityId);
        continue;
      }
      const sig = `${ent.gcjLng}:${ent.gcjLat}:${gm}`;
      if (this._gKeys.get(ent.entityId) === sig) {
        continue;
      }
      const res = await this._geo.lookup({
        entityId: ent.entityId,
        gcjLng: ent.gcjLng,
        gcjLat: ent.gcjLat,
        currentZoneId: ent.currentZoneId,
        enableGeocoder: true,
        gridMeters: gm,
        amap,
      });
      if (!this.isConnected || !this._cfg.enable_geocoder || seq !== this._gSeq) {
        return;
      }
      if (res.locked || this._geo.getBudgetStatus().locked) {
        this._gl = true;
      }
      if (res.status === "cache_hit" || res.status === "geocoded" || res.status === "budget_locked") {
        this._gKeys.set(ent.entityId, sig);
      }
      if (res.address) {
        if (this._ga[ent.entityId] !== res.address) {
          this._ga = { ...this._ga, [ent.entityId]: res.address };
        }
      } else if (res.status === "budget_locked" && ent.entityId in this._ga) {
        const copy = { ...this._ga };
        delete copy[ent.entityId];
        this._ga = copy;
      }
    }

    if (pruned) {
      this._ga = nextMap;
    }
  }

  private _cZd(rerender: boolean): void {
    this._zd = null;
    this._zKey = "";
    this._ze = null;
    this._zcd = false;
    this._rn.clearZoneDraft();
    if (rerender) {
      this._rm();
    }
  }

  private async _sZd(): Promise<void> {
    if (!this._zd) {
      this._rn.clearZoneDraft();
      return;
    }
    await this._rn.syncZoneDraft(
      {
        sessionKey: this._zKey,
        entityId: this._zd.entityId,
        gcjLng: this._zd.gcjLng,
        gcjLat: this._zd.gcjLat,
        radius: this._zd.radius,
        zoneColor: this._zd.zoneColor,
        icon: this._zd.icon,
        isHome: this._zd.isHome,
        isDark: this._dk,
      },
      this._pCtx(),
    );
  }

  private _psSeq = 0;

  private _cp = (): void => {
    this._psSeq += 1;
    this._ps.clearPending();
    this._psRes = [];
    this._psLd = false;
    this._psErr = null;
    this._psScope = null;
    this._psQ = "";
  };

  private _clrPp = (): void => {
    this._pp = null;
    this._rn.setPickedPlace(null, this._dk);
  };

  private async _onPsQ(event: CustomEvent<PoiSearchQueryDetail>): Promise<void> {
    const { query, scope } = event.detail;
    const trimmed = query.trim();
    if (!trimmed) {
      this._cp();
      return;
    }
    const seq = ++this._psSeq;
    this._psScope = scope;
    this._psQ = trimmed;
    this._psLd = true;
    this._psErr = null;
    const res = await this._ps.search({
      query: trimmed,
      amap: this._rn.getAmapNamespace(),
      centerHint: this._rn.isInitialized() ? this._rn.getMapCenter() : undefined,
      amapKey: this._cfg.amap_key,
      serviceHost: this._cfg.service_host,
    });
    if (seq !== this._psSeq || !this.isConnected) {
      return;
    }
    this._psLd = false;
    this._psRes = res.items;
    this._psErr =
      res.status === "budget_locked" || res.status === "error"
        ? (res.error ?? "地点搜索失败")
        : null;
  }

  private _onPsSel(event: CustomEvent<PlaceSelectDetail>): void {
    const { item, scope } = event.detail;
    this._cp();
    if (scope === "global") {
      this._pp = item;
      this._afp = true;
      this._rn.setPickedPlace(item, this._dk);
      this._rn.focusPoint(item.gcjLng, item.gcjLat, 16, this._fO());
      return;
    }
    if (this._zd) {
      const fillName =
        this._zd.mode === "create" && (!this._zd.name.trim() || this._zd.name === this._lpn);
      if (fillName) {
        this._lpn = item.name;
      }
      this._zd = {
        ...this._zd,
        gcjLng: item.gcjLng,
        gcjLat: item.gcjLat,
        ...(fillName ? { name: item.name } : {}),
      };
      this._ze = null;
      const curZoom = this._rn.getMap()?.getZoom() ?? 16;
      this._rn.focusPoint(item.gcjLng, item.gcjLat, Math.max(curZoom, 16), this._fO(this._dt === "tablet" ? 322 : 338));
      void this._sZd();
    }
  }

  private _onZcAt(event: CustomEvent<{ item: PoiItem }>): void {
    const { item } = event.detail;
    if (!this._canZE()) {
      return;
    }
    this._tab = "zones";
    this._zNew({ gcjLng: item.gcjLng, gcjLat: item.gcjLat, name: item.name });
  }

  private _zNew(seed?: { gcjLng: number; gcjLat: number; name?: string }): void {
    if (!this._canZE()) return;
    this._clrPp();
    this._cp();
    const home = this._snap.zones.find((zone) => zone.entityId === "zone.home" && zone.hasLocation);
    const [gcjLng, gcjLat] = seed
      ? [seed.gcjLng, seed.gcjLat]
      : this._rn.isInitialized()
        ? this._rn.getMapCenter()
        : home?.gcjLng !== null && home?.gcjLng !== undefined && home.gcjLat !== null
          ? [home.gcjLng, home.gcjLat]
          : [116.397428, 39.90923];
    const seedName = seed?.name?.trim() ?? "";

    this._lpn = seedName;
    this._sel = null;
    this._pSel = null;
    this._clh();
    this._ze = null;
    this._zcd = false;
    this._afp = true;
    this._zKey = `create:${Date.now()}`;
    this._zd = {
      mode: "create",
      entityId: null,
      isHome: false,
      name: seedName,
      icon: "mdi:map-marker",
      gcjLng,
      gcjLat,
      radius: 150,
      passive: false,
      zoneColor: resolveDraftZoneColor(false, "mdi:map-marker"),
    };
    this._mobHalf();
    this._rm();
    if (seed) {
      this._rn.focusPoint(gcjLng, gcjLat, 16, this._fO(this._dt === "tablet" ? 322 : 338));
    }
    void this._sZd();
  }

  private _zEd(entityId: string): void {
    if (!this._canZE()) return;
    const entity = this._snap.allById.get(entityId);
    if (
      !entity ||
      entity.domain !== "zone" ||
      !entity.hasLocation ||
      entity.gcjLng === null ||
      entity.gcjLat === null
    ) {
      return;
    }
    const isHome = entity.entityId === "zone.home";
    if (!isHome && !entity.editable) {
      return;
    }

    this._clrPp();
    this._cp();
    this._lpn = "";
    this._clh();
    this._ze = null;
    this._zcd = false;
    this._afp = true;
    const icon = entity.icon || (isHome ? "mdi:home" : "mdi:map-marker");
    this._zKey = `edit:${entity.entityId}:${Date.now()}`;
    this._zd = {
      mode: "edit",
      entityId: entity.entityId,
      isHome,
      name: entity.rawName,
      icon,
      gcjLng: entity.gcjLng,
      gcjLat: entity.gcjLat,
      radius: Math.max(isHome ? 1 : 10, Math.round(entity.radius)),
      passive: isHome ? false : entity.passive,
      zoneColor: entity.zoneColor,
    };
    this._rm();
    this._rn.focusEntity(entity, { ...this._fO(this._dt === "tablet" ? 322 : 338), zoom: 15 });
    void this._sZd();
  }

  private _zCh(event: CustomEvent<Partial<ZoneEditorDraft>>): void {
    if (!this._zd || !event.detail) {
      return;
    }
    const nextIcon = event.detail.icon !== undefined ? event.detail.icon : this._zd.icon;
    const nextColor =
      event.detail.icon !== undefined && !this._zd.isHome
        ? resolveDraftZoneColor(false, nextIcon.trim())
        : this._zd.zoneColor;
    this._zd = {
      ...this._zd,
      ...event.detail,
      icon: nextIcon,
      zoneColor: nextColor,
    };
    this._ze = null;
    void this._sZd();
  }

  private _zCn(): void {
    if (this._zs) {
      return;
    }
    this._cZd(true);
  }

  private async _zSv(): Promise<void> {
    if (this._zs || !this._zd) {
      return;
    }
    const draft = this._zd;
    const existing = draft.entityId ? this._snap.allById.get(draft.entityId) : undefined;
    this._zs = true;
    this._ze = null;
    try {
      const result = await saveZoneDraft(this._hs, draft, existing?.rawName);
      this._cZd(false);
      if (result.entityId && this._snap.allById.has(result.entityId)) {
        this._sel = result.entityId;
      } else if (result.entityId) {
        this._pSel = result.entityId;
        this._sel = null;
      }
      this._rm();
    } catch (error) {
      this._ze = error instanceof Error ? error.message : "保存区域失败。";
    } finally {
      this._zs = false;
    }
  }

  private async _zDl(): Promise<void> {
    if (this._zs || !this._zd || this._zd.mode !== "edit" || this._zd.isHome || !this._zd.entityId) {
      return;
    }
    const entityId = this._zd.entityId;
    const existing = this._snap.allById.get(entityId);
    this._zs = true;
    this._ze = null;
    try {
      await deleteStorageZone(this._hs, entityId, existing?.rawName);
      this._cZd(false);
      this._sel = null;
      this._pSel = null;
      this._clh();
      this._rm();
    } catch (error) {
      this._ze = error instanceof Error ? error.message : "删除区域失败。";
      this._zcd = false;
    } finally {
      this._zs = false;
    }
  }

  private _onTab(event: CustomEvent<TabChangeDetail>): void {
    this._tab = event.detail.tab;
    this._sel = null;
    this._pSel = null;
    this._cp();
    this._cZd(false);
    this._clh();
    this._rm();
    this._sync();

    if (this._cfg.auto_fit && !this._afp) {
      this._fit(false);
    }
  }

  private _onBack(): void {
    this._sel = null;
    this._clh();
    this._rm();
  }

  private _onShH(event: CustomEvent<SheetHeightChangeDetail>): void {
    this._svh = event.detail.sheetVisibleHeight;
    if (event.detail.halfHeight > 0) {
      this._shh = event.detail.halfHeight;
    }
    this._updLogo();
  }

  private _onShS(event: CustomEvent<SheetSnapChangeDetail>): void {
    this._sd = event.detail.detent;
    this._sync();
  }

  private _onSbL(event: CustomEvent<SidebarLayoutChangeDetail>): void {
    if (event.detail.width > 0) {
      this._sbw = event.detail.width;
    }
    if (event.detail.height >= 0) {
      this._sbh = event.detail.height;
    }
    this._sbc = event.detail.collapsed;
    this._updLogo();
  }

  private _onSbT(): void {
    this._sbc = !this._sbc;
    this._updLogo();
  }

  private async _onCl(): Promise<void> {
    this._cl = !this._cl;
    if (this._cl) {
      await this._rn.ensureClusterPluginReady(this._pCtx());
    }
    this._rm();
  }

  private _onFA(): void {
    this._pFl();
    this._uz = false;
    this._afp = false;
    this._sel = null;
    this._clh();
    this._rm();
    this._fit(false);
  }

  private _onLy(event: CustomEvent<LayersChangeDetail>): void {
    this._ly = event.detail.layers;
    this._rn.setLayers(this._ly);
  }

  private _onVm(event: CustomEvent<ViewModeChangeDetail>): void {
    this._vm = event.detail.viewMode;
    this._rn.getMap()?.setPitch?.(this._vm === "3D" ? 45 : 0, false, 250);
  }

  private _onRty(): void {
    this._clrRt();
    if (this._rn.isInitialized()) {
      this._rn.destroy();
    }
    mapInitCircuitBreaker.manualReset();
    this._me = null;
    this._nif = true;
    this._sync();
    void this._im("manual");
  }

  private _mkOv() {
    const peopleCount = this._snap.people.length;
    const zoneCount = this._snap.zones.length;

    return html`<div class="status-backdrop" data-onboarding="missing-key"><div class="status-card"><div class="status-head"><span class="status-icon">${renderCardIcon("pin", 20)}</span><span>HA AMap Card 待配置</span></div><p class="status-desc"> 请在卡片编辑器中填入高德 Web 端（JS API）Key 与安全密钥（securityJsCode）。 </p><ul class="status-list"><li>高德控制台仅选择「Web端(JS API)」，不要选 Web 服务。</li><li>私网 Tailnet / LAN 请保持 Referer 白名单为空。</li><li>账号余额保持 0.00 元且不开通流量包，避免任何超额扣费。</li></ul><div class="status-meta"> 当前检测到 ${peopleCount} 位成员 · ${zoneCount} 个区域（预览模式） </div></div></div>`;
  }

  private _coOv() {
    const reasonText =
      this._cs.message ||
      this._me ||
      "地图初始化异常，已暂停自动重试以保护高德月配额。";

    return html`<div class="status-backdrop" data-circuit-overlay="OPEN"><div class="status-card"><div class="status-head"><span class="status-icon error">${renderCardIcon("alert", 20)}</span><span>地图加载已熔断保护</span></div><p class="status-desc">${reasonText}</p>${this._cs.infocode
            ? html`<div class="status-meta">错误码：${this._cs.infocode}</div>`
            : nothing}<button type="button" class="retry-btn" data-action="circuit-retry" @click=${this._onRty} >${renderCardIcon("refresh", 16)}<span>重试</span></button></div></div>`;
  }

  protected render() {
    const hydratingKey = !this._cfg.amap_key && !this._rc.amap_key && (this._il || (!this._if && Boolean(this._hs?.callWS)));
    const missingKey = !this._cfg.amap_key && !hydratingKey;
    const circuitOpen = this._cs.state === "OPEN";
    const showControls = !missingKey && !hydratingKey && !circuitOpen;
    const showOverview = showControls && this._lm !== "compact";

    return html`<div class="map-slot-wrap"><slot name="map"></slot></div><div class="overlay-root">${showControls
          ? html`<amap-controls .darkMode=${this._dk} .deviceTier=${this._dt} .clusterEnabled=${this._cl} .layers=${this._ly} .viewMode=${this._vm} @zoom-in=${() => {
                  this._uz = true;
                  this._rn.zoomIn();
                }} @zoom-out=${() => {
                  this._uz = true;
                  this._rn.zoomOut();
                }} @toggle-cluster=${this._onCl} @fit-all=${this._onFA} @layers-change=${this._onLy} @view-mode-change=${this._onVm} ></amap-controls>`
          : nothing} ${showOverview
          ? html`<amap-overview .layoutMode=${this._lm === "desktop" ? "desktop" : "mobile"} .deviceTier=${this._dt} .darkMode=${this._dk} .isPanel=${this._pn} .isAdmin=${Boolean(this._hs?.user?.is_admin)} .snapshot=${this._snap} .activeTab=${this._tab} .selectedEntityId=${this._sel} .sheetDetent=${this._sd} .containerHeight=${this._ch} .navigationProvider=${this._cfg.navigation_provider} .sidebarCollapsed=${this._sbc} .hoursToShow=${this._hrs} .historyLoading=${this._hl} .historyError=${this._he} .historyPoints=${this._hp} .zoneActivity=${this._za} .roadSnapAvailable=${this._cfg.enable_road_snap} .roadSnapLoading=${this._rsLd} .trackConfidence=${this._tCf} .focusedActivityKey=${this._fKey} .followActive=${this._pbFl} .followPaused=${this._pbPz} .seekRequest=${this._skReq} .reportedPointCount=${this._ancCnt} .legCount=${this._al().length} .geocodedAddresses=${this._ga} .geocoderBudgetLocked=${this._gl} .enableZoneEdit=${this._cfg.enable_zone_edit} .zoneDraft=${this._zd} .zoneSaving=${this._zs} .zoneError=${this._ze} .zoneConfirmDelete=${this._zcd} .placeSearchResults=${this._psRes} .placeSearchLoading=${this._psLd} .placeSearchError=${this._psErr} .placeSearchScope=${this._psScope} .placeSearchQuery=${this._psQ} .pickedPlace=${this._pp} @tab-change=${this._onTab} @select-entity=${(e: CustomEvent<SelectEntityDetail>) =>
                  this._selEnt(e.detail.entityId)} @back-to-list=${this._onBack} @sheet-height-change=${this._onShH} @sheet-snap-change=${this._onShS} @sidebar-layout-change=${this._onSbL} @sidebar-collapse-toggle=${this._onSbT} @history-hours-change=${this._onHrs} @timeline-sample=${this._onSample} @timeline-play-state=${this._onPs} @timeline-follow-toggle=${this._onFt} @timeline-focus-point=${this._onFocusPt} @timeline-reset-focus=${this._onRstFocus} @place-search-query=${this._onPsQ} @place-search-clear=${this._cp} @place-select=${this._onPsSel} @picked-place-clear=${this._clrPp} @zone-create-at-place=${this._onZcAt} @zone-create-start=${() => this._zNew()} @zone-edit-start=${(e: CustomEvent<{ entityId: string }>) =>
                  this._zEd(e.detail.entityId)} @zone-draft-change=${this._zCh} @zone-cancel=${this._zCn} @zone-save=${this._zSv} @zone-delete-prompt=${() => {
                  this._zcd = true;
                }} @zone-delete-cancel=${() => {
                  this._zcd = false;
                }} @zone-delete-confirm=${this._zDl} ></amap-overview>`
          : nothing} ${missingKey
          ? this._mkOv()
          : circuitOpen
            ? this._coOv()
            : nothing}</div>`;
  }
}

export function registerHaAmapCard(): void {
  if (typeof customElements !== "undefined" && !customElements.get("ha-amap-card")) {
    customElements.define("ha-amap-card", HaAmapCard);
  }
  registerHaAmapCardEditor();

  if (typeof window !== "undefined") {
    const cards: CustomCardEntry[] = window.customCards ?? [];
    window.customCards = cards;
    if (!cards.some((entry) => entry.type === "ha-amap-card")) {
      cards.push({
        type: "ha-amap-card",
        name: "HA AMap Card",
        description: "Home Assistant 高德矢量地图卡片，适配手机底部手势抽屉与桌面浮窗",
        preview: true,
        documentationURL: "https://github.com/Gaotity/ha-amap",
      });
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "ha-amap-card": HaAmapCard;
  }
}
