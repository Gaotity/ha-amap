import { debounce } from "es-toolkit";
import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { formatCoordinateFallback } from "../amap/geocoder-service";
import type { PoiItem } from "../amap/place-search-service";
import type { ParsedEntitiesSnapshot, ParsedMapEntity } from "../data/entities";
import type { HistoryTrackPoint, TrackConfidenceSummary, ZoneActivityItem } from "../data/history";
import { computeDraftWgs84, type ZoneEditorDraft } from "../data/zones";
import { buildNavigationTargets } from "../geo/navigation";
import type { SheetDetent } from "../gesture/sheet-gesture";
import {
  ZONE_ICON_PRESETS,
  renderCardIcon,
  renderSvgPath,
  resolveEntityIconPath,
} from "../icons";
import type { NavigationProvider, TabId } from "../types/config";
import type { AmapBottomSheet } from "./amap-bottom-sheet";
import "./amap-bottom-sheet";
import "./amap-timeline";

export type OverviewLayoutMode = "mobile" | "desktop";
export type OverviewDeviceTier = "mobile" | "tablet" | "desktop" | "compact";

export interface TabChangeDetail {
  tab: TabId;
}

export interface SelectEntityDetail {
  entityId: string;
}

export interface SidebarLayoutChangeDetail {
  width: number;
  height: number;
  collapsed: boolean;
}

export interface HassMoreInfoDetail {
  entityId: string;
  view?: string;
}

export type PoiSearchScope = "global" | "zone";

export interface PoiSearchQueryDetail {
  query: string;
  scope: PoiSearchScope;
}

export interface PlaceSelectDetail {
  item: PoiItem;
  scope: PoiSearchScope;
}

const TAB_LABELS: Record<TabId, string> = {
  people: "人员",
  devices: "设备",
  zones: "区域",
};

function selectAmapUrlForPlatform(
  targets: ReturnType<typeof buildNavigationTargets>,
): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return /iPhone|iPad|iPod/i.test(ua)
    ? targets.amapIosUrl
    : /Android/i.test(ua)
      ? targets.amapAndroidUrl
      : targets.amapWebUrl;
}

export class AmapOverview extends LitElement {
  static properties = {
    layoutMode: { type: String },
    deviceTier: { type: String, reflect: true, attribute: "data-tier" },
    darkMode: { type: Boolean },
    isPanel: { type: Boolean },
    isAdmin: { type: Boolean },
    snapshot: { type: Object },
    activeTab: { type: String, reflect: true, attribute: "data-tab" },
    selectedEntityId: { type: String },
    sheetDetent: { type: String },
    containerHeight: { type: Number },
    navigationProvider: { type: String },
    sidebarCollapsed: { type: Boolean },
    hoursToShow: { type: Number },
    historyLoading: { type: Boolean },
    historyError: { type: String },
    historyPoints: { type: Array },
    zoneActivity: { type: Array },
    roadSnapAvailable: { type: Boolean },
    roadSnapLoading: { type: Boolean },
    trackConfidence: { type: Object },
    focusedActivityKey: { type: String },
    followActive: { type: Boolean },
    followPaused: { type: Boolean },
    seekRequest: { type: Object },
    reportedPointCount: { type: Number },
    legCount: { type: Number },
    geocodedAddresses: { type: Object },
    geocoderBudgetLocked: { type: Boolean },
    enableZoneEdit: { type: Boolean },
    zoneDraft: { type: Object },
    zoneSaving: { type: Boolean },
    zoneError: { type: String },
    zoneConfirmDelete: { type: Boolean },
    placeSearchResults: { type: Array },
    placeSearchLoading: { type: Boolean },
    placeSearchError: { type: String },
    placeSearchScope: { type: String },
    placeSearchQuery: { type: String },
    pickedPlace: { type: Object },
    _ciOpen: { state: true },
  };

  static styles = css`:host{position:absolute;inset:0;z-index:4;pointer-events:none;display:block;padding-bottom:var(--amap-sb,0px);box-sizing:border-box;font-family:inherit;color-scheme:dark;--b:var(--ha-card-background,var(--card-background-color,#1c1c1c));--f:var(--primary-text-color,#e1e1e1);--s:var(--secondary-text-color,#9ca3af);--r:var(--divider-color,rgba(255,255,255,.1));--c:var(--secondary-background-color,#141414);--p:var(--card-background-color,#2a2a2a);--pf:#fff;--a:var(--secondary-background-color,#2b2d3a);--m:var(--secondary-background-color,rgba(255,255,255,.04));--h:0 8px 28px rgba(0,0,0,.34)}:host([data-theme=light]){color-scheme:light;--b:var(--ha-card-background,var(--card-background-color,#fff));--f:var(--primary-text-color,#212121);--s:var(--secondary-text-color,#6b7280);--r:var(--divider-color,rgba(0,0,0,.1));--c:var(--secondary-background-color,#eef1f4);--p:#fff;--pf:#111827;--a:var(--secondary-background-color,#e5e7eb);--m:var(--secondary-background-color,#f3f4f6);--h:0 8px 24px rgba(0,0,0,.14)}.desktop-sidebar{position:absolute;top:12px;bottom:auto;inset-inline-start:12px;height:auto;max-height:calc(100% - 24px - var(--amap-sb,0px));display:flex;flex-direction:column;border-radius:16px;background:var(--b);color:var(--f);border:1px solid var(--r);box-shadow:var(--h);pointer-events:auto;overflow:hidden;transition:width .2s cubic-bezier(.2,0,0,1)}.desktop-sidebar.collapsed{bottom:auto;height:auto;width:auto!important;border-radius:14px}.desktop-header{display:flex;align-items:center;gap:8px;padding:8px 10px 6px;flex:0 0 auto}.desktop-header.detail{padding:12px 16px 10px}.collapsed-bar{display:inline-flex;align-items:center;gap:5px;padding:5px}.segmented-track.compact{display:inline-flex;gap:3px;padding:3px;border-radius:10px}.segmented-track.compact .tab-btn{height:30px;padding:0 12px;border-radius:7px;font-size:12.5px;white-space:nowrap}.icon-action-btn.compact{width:32px;height:32px;flex:0 0 32px;border-radius:9px}.collapsed-chip-btn{display:inline-flex;align-items:center;gap:8px;height:42px;max-width:268px;padding:0 10px 0 7px;border:0;border-radius:13px;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:start;box-sizing:border-box}.collapsed-chip-btn:hover{background:#7f7f7f24}.collapsed-chip-btn .avatar-box,.collapsed-chip-btn .zone-badge{width:28px;height:28px;flex:0 0 28px;border-radius:8px;font-size:12px}.collapsed-chip-btn .zone-badge svg,.collapsed-chip-btn .avatar-box svg{width:15px;height:15px}.chip-text{display:inline-flex;align-items:baseline;gap:5px;min-width:0;overflow:hidden;white-space:nowrap}.chip-title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis}.chip-sub{font-size:12px;color:var(--s);overflow:hidden;text-overflow:ellipsis}.chip-chev{display:inline-flex;flex:0 0 auto;color:var(--s)}.desktop-tabs-wrap{flex:1 1 auto;min-width:0}.collapse-pill-btn{width:34px;height:34px;padding:0;border:0;border-radius:10px;background:var(--c);color:var(--s);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 auto}.collapse-pill-btn:hover{background:#7f7f7f24;color:var(--f)}.desktop-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior-y:contain}.desktop-scroll,.entity-list,.place-results{scrollbar-width:thin;scrollbar-color:rgba(148,163,184,.26) transparent}.desktop-scroll::-webkit-scrollbar,.entity-list::-webkit-scrollbar,.place-results::-webkit-scrollbar{width:4px;height:4px}.desktop-scroll::-webkit-scrollbar-track,.entity-list::-webkit-scrollbar-track,.place-results::-webkit-scrollbar-track{background:transparent}.desktop-scroll::-webkit-scrollbar-thumb,.entity-list::-webkit-scrollbar-thumb,.place-results::-webkit-scrollbar-thumb{background:rgba(148,163,184,.24);border-radius:999px}.desktop-scroll:hover::-webkit-scrollbar-thumb,.entity-list:hover::-webkit-scrollbar-thumb,.place-results:hover::-webkit-scrollbar-thumb{background:rgba(148,163,184,.42)}.tabs-bar{padding:0 12px 8px}.desktop-header .tabs-bar,.desktop-header .detail-header{padding:0}.segmented-track{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:3px;padding:3px;border-radius:10px;background:var(--c)}.tab-btn{height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:7px;background:transparent;color:var(--s);font-size:12.5px;font-weight:600;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,color .14s ease}.tab-btn[aria-selected=true]{background:var(--p);color:var(--pf);box-shadow:0 1px 4px #0003}.tab-cnt{font-size:11px;font-weight:500;opacity:.62;font-variant-numeric:tabular-nums;margin-inline-start:4px}.tab-btn[aria-selected=true] .tab-cnt{opacity:.88}.place-search-wrap{padding:0 10px 6px;display:flex;flex-direction:column;gap:6px}.place-search-wrap.zone{padding:0}.list-toolbar{display:flex;align-items:center;gap:6px}.place-search-box{position:relative;flex:1 1 auto;min-width:0;display:flex;align-items:center;height:34px;padding:0 6px 0 9px;border-radius:9px;border:1px solid var(--r);background:var(--m);gap:6px;box-sizing:border-box}.place-search-ico{display:inline-flex;color:var(--s);flex:0 0 auto}.place-search-input{flex:1 1 auto;min-width:0;align-self:stretch;border:0;background:transparent;color:var(--f);font:inherit;font-size:12.5px;outline:0;padding:0}.place-search-clear{width:22px;height:22px;border:0;border-radius:6px;padding:0;background:transparent;color:var(--s);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 22px}.place-search-clear:hover{background:#7f7f7f24;color:var(--f)}.zone-create-pill{height:34px;padding:0 10px;border-radius:9px;border:1px solid rgba(56,189,248,.3);background:rgba(3,169,244,.16);color:var(--primary-color,#03a9f4);font-size:12.5px;font-weight:600;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;flex:0 0 auto;cursor:pointer;box-sizing:border-box}.zone-create-pill:hover{background:rgba(3,169,244,.24)}.place-results{display:flex;flex-direction:column;gap:2px;padding:4px;border-radius:10px;border:1px solid var(--r);background:var(--c);max-height:220px;overflow-y:auto}.place-result-btn{width:100%;border:0;border-radius:8px;padding:7px 8px;background:transparent;color:inherit;text-align:start;cursor:pointer;display:flex;flex-direction:column;gap:2px;box-sizing:border-box}.place-result-btn:hover{background:#7f7f7f24}.place-result-title{font-size:12.5px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.place-result-sub{font-size:11px;line-height:1.25;color:var(--s);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.place-state{padding:8px;text-align:center;font-size:12px;color:var(--s)}.place-state.err{color:#ef4444}.picked-card{margin:0 10px 8px;padding:9px 10px;border-radius:12px;border:1px solid var(--r);background:var(--m);display:flex;flex-direction:column;gap:7px}.picked-head{display:flex;align-items:flex-start;gap:8px}.picked-text{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}.picked-title{font-size:13px;font-weight:600;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.picked-sub{font-size:11.5px;color:var(--s);line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.picked-actions{display:flex;flex-wrap:wrap;gap:6px}.picked-actions .nav-btn{flex:1 1 88px;min-height:30px;padding:5px 8px;font-size:12px;border-radius:8px}.picked-actions .zone-action-btn{min-height:32px;font-size:12px}.entity-list{display:flex;flex-direction:column;padding:0 8px 6px;gap:2px}.entity-row{display:flex;align-items:center;gap:10px;width:100%;padding:6px 8px;min-height:46px;border:0;border-radius:10px;background:transparent;color:inherit;text-align:start;cursor:pointer;box-sizing:border-box}.entity-row:hover{background:#7f7f7f1f}.entity-row.selected{background:#03a9f424}.entity-row.dimmed{opacity:.48}.avatar-box,.zone-badge{width:34px;height:34px;border-radius:9px;flex:0 0 34px;display:flex;align-items:center;justify-content:center;overflow:hidden}.avatar-box{background:var(--a);color:var(--f);font-size:13.5px;font-weight:600}.avatar-box img{width:100%;height:100%;object-fit:cover;display:block}.zone-badge{color:#fff;box-shadow:inset 0 0 0 1px rgba(255,255,255,.16)}.avatar-box svg,.zone-badge svg{width:17px;height:17px}.row-text{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}.row-title{font-size:13.5px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.row-subtitle{font-size:11.5px;line-height:1.25;color:var(--s);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.row-meta{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;margin-inline-start:4px}.occ-pill{padding:2px 6px;border-radius:999px;background:#03a9f424;color:var(--primary-color,#03a9f4);font-size:11px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums}.meta-chip{font-size:11px;color:var(--s);font-variant-numeric:tabular-nums;white-space:nowrap}.row-chev{display:inline-flex;opacity:.42;color:var(--s)}.empty-state{padding:20px 16px;text-align:center;font-size:13px;color:var(--s)}.detail-header{display:flex;align-items:center;gap:10px;padding:4px 16px 10px}.icon-action-btn{width:34px;height:34px;border:0;border-radius:10px;padding:0;background:#7f7f7f24;color:inherit;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 34px}.icon-action-btn:hover{background:#7f7f7f3d}.detail-body{display:flex;flex-direction:column;gap:14px;padding:6px 16px 18px}.detail-body[data-zone-editor]{gap:10px;padding:4px 12px 12px}.detail-meta-list{display:flex;flex-direction:column;gap:9px;padding:12px 14px;border-radius:13px;background:var(--m);font-size:12.5px}.meta-row{display:flex;align-items:center;justify-content:space-between;gap:12px}.meta-label{color:var(--s)}.meta-hint{font-size:11px;color:var(--s)}.nav-actions{display:flex;flex-wrap:wrap;gap:8px}.nav-btn{flex:1 1 120px;min-height:38px;padding:8px 12px;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;gap:6px;font-size:13px;font-weight:600;text-decoration:none;cursor:pointer;box-sizing:border-box}.nav-btn.amap{background:var(--primary-color,#03a9f4);color:#fff}.scrim{position:absolute;inset:0;z-index:1;background:#0000003d;opacity:0;pointer-events:none;transition:opacity .22s ease}.scrim.visible{opacity:1;pointer-events:auto}.nav-btn.apple{background:#7f7f7f29;color:inherit}.zone-footer{flex:0 0 auto;padding:10px 14px 12px;border-top:1px solid var(--r);background:var(--b);display:flex;flex-direction:column;gap:8px}.zone-footer.mobile{position:sticky;bottom:0;z-index:2;margin:2px -12px -12px;padding:10px 14px calc(12px + var(--amap-sb,0px))}.zone-action-btn{width:100%;min-height:36px;padding:6px 12px;border:1px dashed var(--r);border-radius:10px;background:var(--m);color:inherit;font-size:13px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;box-sizing:border-box}.zone-action-btn:hover{background:#03a9f41f;border-color:var(--primary-color,#03a9f4)}.zone-action-btn.solid{border:0;background:#03a9f429;color:var(--primary-color,#03a9f4)}.zone-action-btn.primary{border:0;background:var(--primary-color,#03a9f4);color:#fff}.zone-action-btn.danger{border:0;background:#ef444429;color:#ef4444}.zone-action-btn.danger-solid{border:0;background:#ef4444;color:#fff}.zone-action-btn:disabled{opacity:.45;cursor:not-allowed}.zone-field{display:flex;flex-direction:column;gap:6px;font-size:12px}.zone-field-label{display:flex;align-items:center;justify-content:space-between;color:var(--s);font-weight:600}.link-toggle{border:0;background:transparent;color:var(--primary-color,#03a9f4);font:inherit;font-size:11.5px;font-weight:500;padding:0;cursor:pointer}.zone-input{width:100%;min-height:36px;padding:6px 10px;border-radius:10px;border:1px solid var(--r);background:var(--m);color:inherit;font:inherit;font-size:13px;box-sizing:border-box}.zone-radius-row{display:grid;grid-template-columns:minmax(0,1fr) 88px;gap:8px;align-items:center}.zone-slider{width:100%;margin:0;accent-color:var(--primary-color,#03a9f4);touch-action:none;cursor:pointer}.zone-icon-grid{display:flex;flex-wrap:wrap;gap:6px}.zone-icon-btn{width:32px;height:32px;border-radius:9px;border:1px solid var(--r);background:var(--m);color:inherit;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}.zone-icon-btn.active{background:var(--primary-color,#03a9f4);border-color:var(--primary-color,#03a9f4);color:#fff}.zone-check{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--f);cursor:pointer}.zone-error{padding:8px 10px;border-radius:10px;background:#ef444424;color:#ef4444;font-size:12px;line-height:1.4}.zone-btn-row{display:flex;gap:8px}.zone-btn-row>button{flex:1 1 0}.zone-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}@media (min-height:700px){.desktop-scroll.split{display:flex;flex-direction:column;overflow:hidden}.place-search-wrap,.picked-card,.detail-meta-list,.detail-body>.zone-action-btn,.nav-actions,.empty-state{flex:0 0 auto}.desktop-scroll.split>.entity-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior-y:contain}.desktop-scroll.split>.detail-body{flex:1 1 auto;min-height:0;overflow:hidden}.desktop-scroll.split amap-timeline{flex:1 1 auto;min-height:0}}:host([data-tier=tablet]) .tab-btn,:host([data-tier=mobile]) .tab-btn{height:32px}:host([data-tier=tablet]) .collapse-pill-btn{width:38px;height:38px}:host([data-tier=tablet]) .place-search-box,:host([data-tier=mobile]) .place-search-box,:host([data-tier=tablet]) .zone-create-pill,:host([data-tier=mobile]) .zone-create-pill{height:38px}:host([data-tier=tablet]) .entity-row,:host([data-tier=mobile]) .entity-row{min-height:50px}:host([data-tier=tablet]) .avatar-box,:host([data-tier=tablet]) .zone-badge,:host([data-tier=mobile]) .avatar-box,:host([data-tier=mobile]) .zone-badge{width:36px;height:36px;flex:0 0 36px;border-radius:10px}:host([data-tier=tablet]) .avatar-box svg,:host([data-tier=tablet]) .zone-badge svg,:host([data-tier=mobile]) .avatar-box svg,:host([data-tier=mobile]) .zone-badge svg{width:18px;height:18px}:host([data-tier=tablet]) .zone-icon-btn,:host([data-tier=mobile]) .zone-icon-btn{width:36px;height:36px}:host([data-tier=mobile]) .place-search-wrap{padding:2px 12px 8px}:host([data-tier=mobile]) .picked-card{margin:0 12px 8px}:host([data-tier=mobile]) .place-search-input,:host([data-tier=mobile]) .zone-input{font-size:16px}:host([data-tier=tablet]) .desktop-header.detail .collapse-pill-btn,.desktop-header.detail .collapse-pill-btn{width:34px;height:34px;border:1px solid var(--r);box-sizing:border-box}:host([data-tier=mobile]) .entity-list{padding-bottom:calc(6px + var(--amap-sb,0px))}:host([data-tier=mobile]) .detail-body:not([data-zone-editor]){padding-bottom:calc(18px + var(--amap-sb,0px))}`;

  layoutMode: OverviewLayoutMode = "mobile";
  deviceTier: OverviewDeviceTier = "desktop";
  darkMode = true;
  isPanel = true;
  isAdmin = false;
  snapshot: ParsedEntitiesSnapshot = {
    people: [],
    devices: [],
    zones: [],
    allById: new Map(),
    hasStandaloneDevices: false,
    availableTabs: ["people", "zones"],
  };
  activeTab: TabId = "people";
  selectedEntityId: string | null = null;
  sheetDetent: SheetDetent = "half";
  containerHeight = 0;
  navigationProvider: NavigationProvider = "both";
  sidebarCollapsed = false;
  hoursToShow = 24;
  historyLoading = false;
  historyError: string | null = null;
  historyPoints: HistoryTrackPoint[] = [];
  zoneActivity: ZoneActivityItem[] = [];
  roadSnapAvailable = false;
  roadSnapLoading = false;
  trackConfidence: TrackConfidenceSummary | null = null;
  focusedActivityKey: string | null = null;
  followActive = true;
  followPaused = false;
  seekRequest: { seq: number; timestampMs: number } | null = null;
  reportedPointCount = 0;
  legCount = 1;
  geocodedAddresses: Record<string, string> = {};
  geocoderBudgetLocked = false;
  enableZoneEdit = false;
  zoneDraft: ZoneEditorDraft | null = null;
  zoneSaving = false;
  zoneError: string | null = null;
  zoneConfirmDelete = false;
  placeSearchResults: PoiItem[] = [];
  placeSearchLoading = false;
  placeSearchError: string | null = null;
  placeSearchScope: PoiSearchScope | null = null;
  placeSearchQuery = "";
  pickedPlace: PoiItem | null = null;

  private _so?: ResizeObserver;
  private _sw = 0;
  private _sh = 0;
  private _sc = false;
  private _gQ = "";
  private _zQ = "";
  private readonly _debouncedPs = debounce((scope: PoiSearchScope, query: string) => {
    this._emit("place-search-query", { query, scope } satisfies PoiSearchQueryDetail);
  }, 280);
  private _ciOpen = false;
  private _zSig = "";

  private get _sbEl(): HTMLElement | null {
    return this.renderRoot.querySelector(".desktop-sidebar");
  }

  private get _shEl(): AmapBottomSheet | null {
    return this.renderRoot.querySelector("amap-bottom-sheet");
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._so?.disconnect();
    this._so = undefined;
    this._debouncedPs.cancel();
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("darkMode")) {
      this.setAttribute("data-theme", this.darkMode ? "dark" : "light");
    }
    if (changed.has("deviceTier") || !this.hasAttribute("data-tier")) {
      this.setAttribute("data-tier", this.deviceTier);
    }
    if (changed.has("zoneDraft")) {
      const zSig = this.zoneDraft ? `${this.zoneDraft.mode}:${this.zoneDraft.entityId ?? ""}` : "";
      if (zSig !== this._zSig) {
        this._zSig = zSig;
        this._ciOpen = false;
      }
      if (!this.zoneDraft) {
        this._zQ = "";
      }
    }

    if (
      changed.has("layoutMode") ||
      changed.has("deviceTier") ||
      changed.has("sidebarCollapsed") ||
      changed.has("snapshot") ||
      changed.has("selectedEntityId") ||
      changed.has("zoneDraft") ||
      changed.has("activeTab") ||
      changed.has("historyPoints")
    ) {
      this._obs();
    }
  }

  private _obs(): void {
    if (this.layoutMode !== "desktop") {
      this._so?.disconnect();
      this._so = undefined;
      return;
    }

    const sidebar = this._sbEl;
    if (!sidebar) {
      return;
    }

    const emitCurrent = (measuredWidth: number, measuredHeight: number) => {
      const width = Math.round(measuredWidth);
      const height = Math.round(measuredHeight);
      if (width !== this._sw || height !== this._sh || this.sidebarCollapsed !== this._sc) {
        this._sw = width;
        this._sh = height;
        this._sc = this.sidebarCollapsed;
        this._emit("sidebar-layout-change", { width, height, collapsed: this.sidebarCollapsed });
      }
    };

    if (typeof ResizeObserver !== "undefined" && !this._so) {
      this._so = new ResizeObserver((entries) => {
        const entry = entries[0];
        const w = sidebar.offsetWidth || (entry ? entry.contentRect.width + 2 : 0);
        const h = sidebar.offsetHeight || (entry ? entry.contentRect.height + 2 : 0);
        emitCurrent(w, h);
      });
      this._so.observe(sidebar);
    }

    const isTab = this.deviceTier === "tablet";
    const fallbackW = this.zoneDraft
      ? (isTab ? 322 : 338)
      : this.selectedEntityId
        ? (isTab ? 346 : 374)
        : (isTab ? 290 : 306);
    emitCurrent(
      sidebar.offsetWidth || fallbackW,
      sidebar.offsetHeight,
    );
  }

  private _emit(name: string, detail?: unknown): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private _scrim(): void {
    if (this.sheetDetent !== "full") {
      return;
    }
    this._shEl?.snapTo("half", true);
    this._emit("sheet-snap-change", { detent: "half" });
  }

  private _place(entity: ParsedMapEntity): {
    locationLabel: string;
    subtitle: string;
    isBudgetFallback: boolean;
  } {
    if (entity.domain === "zone" || entity.currentZoneId !== null) {
      return {
        locationLabel: entity.locationLabel,
        subtitle: entity.subtitle,
        isBudgetFallback: false,
      };
    }

    const sub = (lbl: string) => (entity.relativeTime ? `${lbl} · ${entity.relativeTime}` : lbl);
    const geocoded = this.geocodedAddresses?.[entity.entityId]?.trim() ?? "";
    if (geocoded) {
      return { locationLabel: geocoded, subtitle: sub(geocoded), isBudgetFallback: false };
    }
    if (
      this.geocoderBudgetLocked &&
      entity.hasLocation &&
      entity.gcjLng !== null &&
      entity.gcjLat !== null
    ) {
      const coords = formatCoordinateFallback(entity.gcjLng, entity.gcjLat);
      if (coords) {
        return { locationLabel: coords, subtitle: sub(coords), isBudgetFallback: true };
      }
    }

    return {
      locationLabel: entity.locationLabel,
      subtitle: entity.subtitle,
      isBudgetFallback: false,
    };
  }

  private _av(entity: ParsedMapEntity): TemplateResult {
    if (entity.domain === "zone") {
      const fallback = entity.entityId === "zone.home" ? "home" : "pin";
      const iconPath = resolveEntityIconPath(entity.icon ?? undefined, fallback);
      return html`<div class="zone-badge" style="background: ${entity.zoneColor}">${renderSvgPath(iconPath, 20)}</div>`;
    }

    if (entity.domain === "device_tracker") {
      const iconPath = resolveEntityIconPath(entity.icon ?? undefined, "radar");
      return html`<div class="avatar-box">${renderSvgPath(iconPath, 20)}</div>`;
    }

    if (entity.entityPicture) {
      return html`<div class="avatar-box"><img src=${entity.entityPicture} alt=${entity.displayName} /></div>`;
    }

    const initial = entity.displayName.slice(0, 1) || "人";
    return html`<div class="avatar-box">${initial}</div>`;
  }

  private _tCnt(tab: TabId): number {
    return tab === "people"
      ? this.snapshot.people.length
      : tab === "devices"
        ? this.snapshot.devices.length
        : this.snapshot.zones.length;
  }

  private _rt(): TemplateResult {
    return html`<div class="tabs-bar"><div class="segmented-track" role="tablist" aria-label="地图概览分类">${this.snapshot.availableTabs.map(
            (tab) => html`<button type="button" role="tab" class="tab-btn" data-tab=${tab} aria-selected=${String(this.activeTab === tab)} @click=${() => this._emit("tab-change", { tab })} ><span>${TAB_LABELS[tab]}</span><span class="tab-cnt">${this._tCnt(tab)}</span></button>`,
          )}</div></div>`;
  }

  private _onPsIn(scope: PoiSearchScope, raw: string): void {
    if (scope === "global") this._gQ = raw;
    else this._zQ = raw;
    const trimmed = raw.trim();
    if (!trimmed) {
      this._debouncedPs.cancel();
      this._emit("place-search-clear");
      return;
    }
    this._debouncedPs(scope, trimmed);
  }

  private _onPsKey(scope: PoiSearchScope, ev: KeyboardEvent): void {
    if (ev.key === "Enter") {
      ev.preventDefault();
      this._debouncedPs.cancel();
      const val = (ev.target as HTMLInputElement).value.trim();
      if (val) {
        this._emit("place-search-query", { query: val, scope } satisfies PoiSearchQueryDetail);
      }
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      this._clrPs(scope);
    }
  }

  private _clrPs(scope: PoiSearchScope): void {
    this._debouncedPs.cancel();
    if (scope === "global") this._gQ = "";
    else this._zQ = "";
    this._emit("place-search-clear");
  }

  private _onPsFoc(): void {
    if (this.layoutMode === "mobile" && this.sheetDetent !== "full") {
      this._shEl?.snapTo("full", true);
      this._emit("sheet-snap-change", { detent: "full" });
    }
  }

  private _selPs(scope: PoiSearchScope, item: PoiItem): void {
    this._debouncedPs.cancel();
    if (scope === "global") this._gQ = "";
    else this._zQ = "";
    this._emit("place-select", { item, scope } satisfies PlaceSelectDetail);
    if (scope === "global" && this.layoutMode === "mobile" && this.sheetDetent !== "half") {
      this._shEl?.snapTo("half", true);
      this._emit("sheet-snap-change", { detent: "half" });
    }
  }

  private _rps(scope: PoiSearchScope, placeholder: string, canCreateZone = false): TemplateResult {
    const val = scope === "global" ? this._gQ : this._zQ;
    const isScope = this.placeSearchScope === scope;
    const showList =
      isScope &&
      (this.placeSearchLoading ||
        Boolean(this.placeSearchError) ||
        this.placeSearchResults.length > 0 ||
        this.placeSearchQuery.trim().length > 0);
    const searchBox = html`<div class="place-search-box"><span class="place-search-ico">${renderCardIcon("search", 16)}</span><input type="text" class="place-search-input" data-place-search=${scope} placeholder=${placeholder} .value=${val} @focus=${() => this._onPsFoc()} @input=${(e: Event) => this._onPsIn(scope, (e.target as HTMLInputElement).value)} @keydown=${(e: KeyboardEvent) => this._onPsKey(scope, e)} />${val.length > 0 || (isScope && this.placeSearchQuery.length > 0)
      ? html`<button type="button" class="place-search-clear" data-action="place-search-clear" aria-label="清除搜索" title="清除搜索" @click=${() => this._clrPs(scope)}>${renderCardIcon("close", 14)}</button>`
      : nothing}</div>`;
    return html`<div class=${scope === "zone" ? "place-search-wrap zone" : "place-search-wrap"}>${scope === "global"
      ? html`<div class="list-toolbar">${searchBox}${canCreateZone
          ? html`<button type="button" class="zone-create-pill" data-action="zone-create" @click=${() => this._emit("zone-create-start")}>${renderCardIcon("plus", 14)}<span>新建</span></button>`
          : nothing}</div>`
      : searchBox}${showList
      ? html`<div class="place-results" data-place-results=${scope}>${this.placeSearchLoading
          ? html`<div class="place-state">搜索中…</div>`
          : this.placeSearchError
            ? html`<div class="place-state err">${this.placeSearchError}</div>`
            : this.placeSearchResults.length === 0
              ? html`<div class="place-state">未找到匹配地点</div>`
              : this.placeSearchResults.map((item) => {
                  const sub = [item.district, item.address].filter(Boolean).join(" · ");
                  return html`<button type="button" class="place-result-btn" data-place-result-id=${item.id} @click=${() => this._selPs(scope, item)}><span class="place-result-title">${item.name}</span>${sub ? html`<span class="place-result-sub">${sub}</span>` : nothing}</button>`;
                })}</div>`
      : nothing}</div>`;
  }

  private _rpp(): TemplateResult | typeof nothing {
    const item = this.pickedPlace;
    if (!item) return nothing;
    const sub = [item.district, item.address].filter(Boolean).join(" · ");
    const targets = buildNavigationTargets({ gcjLng: item.gcjLng, gcjLat: item.gcjLat, name: item.name });
    const showAmap = this.navigationProvider === "amap" || this.navigationProvider === "both";
    const showApple = this.navigationProvider === "apple" || this.navigationProvider === "both";
    const canCreate = this.isAdmin && this.enableZoneEdit;
    return html`<div class="picked-card" data-picked-place-card><div class="picked-head"><div class="picked-text"><div class="picked-title">${item.name}</div>${sub ? html`<div class="picked-sub">${sub}</div>` : nothing}</div><button type="button" class="place-search-clear" data-action="picked-place-clear" aria-label="清除选点" title="清除选点" @click=${() => this._emit("picked-place-clear")}>${renderCardIcon("close", 15)}</button></div><div class="picked-actions">${showAmap ? html`<a class="nav-btn amap" data-nav="amap" href=${selectAmapUrlForPlatform(targets)} target="_blank" rel="noopener noreferrer">${renderCardIcon("navigation", 14)}<span>高德</span></a>` : nothing}${showApple ? html`<a class="nav-btn apple" data-nav="apple" href=${targets.appleMapsUrl} target="_blank" rel="noopener noreferrer">${renderCardIcon("pin", 14)}<span>Apple</span></a>` : nothing}${canCreate ? html`<button type="button" class="zone-action-btn solid" data-action="zone-create-at-place" @click=${() => this._emit("zone-create-at-place", { item })}>${renderCardIcon("plus", 14)}<span>在此新建围栏</span></button>` : nothing}</div></div>`;
  }

  private _rl(): TemplateResult {
    let items: ParsedMapEntity[];
    if (this.activeTab === "zones") {
      items = this.snapshot.zones;
    } else if (this.activeTab === "devices") {
      items = this.snapshot.devices;
    } else {
      const located = this.snapshot.people.filter((person) => person.hasLocation);
      items =
        this.isPanel || located.length === 0 ? this.snapshot.people : located;
    }

    const canCreateZone =
      this.activeTab === "zones" && this.isAdmin && this.enableZoneEdit;

    return html`${this._rps("global", "搜索高德地点…", canCreateZone)}${this._rpp()}${items.length === 0
        ? html`<div class="empty-state">暂无可显示实体</div>`
        : html`<div class="entity-list" role="list">${items.map((entity) => {
                const isDimmed = this.isPanel && !entity.hasLocation;
                const isSelected = entity.entityId === this.selectedEntityId;
                const classes = [
                  "entity-row",
                  isSelected ? "selected" : "",
                  isDimmed ? "dimmed" : "",
                ]
                  .filter(Boolean)
                  .join(" ");

                const isZone = entity.domain === "zone";
                const subtitle = isZone
                  ? entity.occupants.length > 0
                    ? entity.occupants.map((p) => p.displayName).join("、")
                    : entity.passive
                      ? "被动围栏 · 空闲"
                      : "空闲"
                  : this._place(entity).subtitle || entity.state;
                const meta = isZone
                  ? html`${entity.occupants.length > 0 ? html`<span class="occ-pill">${entity.occupants.length} 人</span>` : nothing}<span class="meta-chip">${Math.round(entity.radius)} m</span>`
                  : entity.batteryLevel !== null
                    ? html`<span class="meta-chip">${Math.round(entity.batteryLevel)}%</span>`
                    : nothing;

                return html`<button type="button" role="listitem" class=${classes} data-entity-id=${entity.entityId} data-located=${String(entity.hasLocation)} @click=${() => this._emit("select-entity", { entityId: entity.entityId })} >${this._av(entity)}<div class="row-text"><div class="row-title">${entity.displayName}</div><div class="row-subtitle">${subtitle}</div></div><span class="row-meta">${meta}<span class="row-chev">${renderCardIcon("collapseRight", 14)}</span></span></button>`;
              })}</div>`} `;
  }

  private _dh(entity: ParsedMapEntity): TemplateResult {
    const display = this._place(entity);
    return html`<div class="detail-header"><button type="button" class="icon-action-btn" data-action="back" aria-label="返回列表" title="返回列表" @click=${() => this._emit("back-to-list")} >${renderCardIcon("back", 18)}</button>${this._av(entity)}<div class="row-text"><div class="row-title">${entity.displayName}</div><div class="row-subtitle">${display.subtitle || entity.state}</div></div>${this.isAdmin
          ? html`<button type="button" class="icon-action-btn" data-action="entity-settings" aria-label="实体设置" title="实体设置" @click=${() => this._emit("hass-more-info", { entityId: entity.entityId, view: "settings" })} >${renderCardIcon("settings", 18)}</button>`
          : nothing}</div>`;
  }

  private _db(entity: ParsedMapEntity): TemplateResult {
    const display = this._place(entity);
    const hasCoords =
      entity.hasLocation && entity.gcjLng !== null && entity.gcjLat !== null;
    const targets = hasCoords
      ? buildNavigationTargets({
          gcjLng: entity.gcjLng!,
          gcjLat: entity.gcjLat!,
          wgsLng: entity.wgsLng ?? undefined,
          wgsLat: entity.wgsLat ?? undefined,
          name: entity.displayName,
          isOutsideChina: entity.isOutsideChina,
        })
      : null;

    const showAmap =
      this.navigationProvider === "amap" || this.navigationProvider === "both";
    const showApple =
      this.navigationProvider === "apple" || this.navigationProvider === "both";

    const mr = (l: string, v: unknown) => html`<div class="meta-row"><span class="meta-label">${l}</span><span>${v}</span></div>`;
    return html`<div class="detail-body" data-detail-entity=${entity.entityId}><div class="detail-meta-list">${mr("状态", display.locationLabel || entity.state)} ${display.isBudgetFallback
            ? html`<div class="meta-hint" data-geocoder-fallback="locked">逆地理已降级（今日配额保护）</div>`
            : nothing} ${entity.relativeTime ? mr("更新时间", entity.relativeTime) : nothing} ${entity.gpsAccuracy !== null ? mr("定位精度", `${Math.round(entity.gpsAccuracy)} m`) : nothing} ${entity.batteryLevel !== null ? mr("电量", `${Math.round(entity.batteryLevel)}%`) : nothing} ${entity.domain === "zone"
            ? html` ${mr("区域半径", `${Math.round(entity.radius)} m`)} ${this.isAdmin && this.enableZoneEdit && entity.entityId !== "zone.home" && entity.editable === false
                  ? html`<div class="meta-row" data-zone-readonly="yaml"><span class="meta-label">配置来源</span><span>YAML（只读）</span></div>`
                  : nothing} `
            : nothing}</div>${entity.domain === "zone" &&
        this.isAdmin &&
        this.enableZoneEdit &&
        (entity.entityId === "zone.home" || entity.editable !== false)
          ? html`<button type="button" class="zone-action-btn solid" data-action="zone-edit" @click=${() => this._emit("zone-edit-start", { entityId: entity.entityId })} >${renderCardIcon("edit", 16)}<span>${entity.entityId === "zone.home" ? "编辑家区域" : "编辑地理围栏"}</span></button>`
          : nothing} ${targets
          ? html`<div class="nav-actions">${showAmap
                  ? html`<a class="nav-btn amap" data-nav="amap" href=${selectAmapUrlForPlatform(targets)} data-web-url=${targets.amapWebUrl} target="_blank" rel="noopener noreferrer" >${renderCardIcon("navigation", 16)}<span>高德地图导航</span></a>`
                  : nothing} ${showApple
                  ? html`<a class="nav-btn apple" data-nav="apple" href=${targets.appleMapsUrl} target="_blank" rel="noopener noreferrer" >${renderCardIcon("pin", 16)}<span>Apple Maps</span></a>`
                  : nothing}</div>`
          : html`<div class="empty-state">暂无有效坐标位置</div>`} ${this.hoursToShow > 0
          ? html`<amap-timeline .entityId=${entity.entityId} .hoursToShow=${this.hoursToShow} .loading=${this.historyLoading} .error=${this.historyError} .points=${this.historyPoints} .zoneActivity=${this.zoneActivity} .roadSnapAvailable=${this.roadSnapAvailable} .roadSnapLoading=${this.roadSnapLoading} .trackConfidence=${this.trackConfidence} .focusedActivityKey=${this.focusedActivityKey} .followActive=${this.followActive} .followPaused=${this.followPaused} .seekRequest=${this.seekRequest} .reportedPointCount=${this.reportedPointCount} .legCount=${this.legCount} .isZone=${entity.domain === "zone"} .darkMode=${this.darkMode} ></amap-timeline>`
          : nothing}</div>`;
  }

  private _zdh(draft: ZoneEditorDraft): TemplateResult {
    const iconPath = resolveEntityIconPath(draft.icon || undefined, draft.isHome ? "home" : "pin");
    const title =
      draft.mode === "create"
        ? "新建地理围栏"
        : draft.isHome
          ? "编辑家区域"
          : "编辑地理围栏";
    return html`<div class="detail-header" data-zone-editor-header=${draft.mode}><button type="button" class="icon-action-btn" data-action="zone-cancel" aria-label="取消编辑" title="取消编辑" ?disabled=${this.zoneSaving} @click=${() => this._emit("zone-cancel")} >${renderCardIcon("back", 18)}</button><div class="zone-badge" style="background: ${draft.zoneColor}">${renderSvgPath(iconPath, 20)}</div><div class="row-text"><div class="row-title">${title}</div><div class="row-subtitle">拖拽圆心或边缘，也可点击地图选点</div></div></div>`;
  }

  private _zdf(draft: ZoneEditorDraft): TemplateResult {
    const canSave = !this.zoneSaving && draft.name.trim().length > 0;
    return html`<div class="zone-btn-row"><button type="button" class="zone-action-btn primary" data-action="zone-save" ?disabled=${!canSave} @click=${() => this._emit("zone-save")} >${this.zoneSaving ? "保存中…" : "保存"}</button><button type="button" class="zone-action-btn" data-action="zone-cancel" ?disabled=${this.zoneSaving} @click=${() => this._emit("zone-cancel")} >取消</button></div>${draft.mode === "edit" && !draft.isHome
      ? this.zoneConfirmDelete
        ? html`<div class="zone-btn-row"><button type="button" class="zone-action-btn danger-solid" data-action="zone-delete-confirm" ?disabled=${this.zoneSaving} @click=${() => this._emit("zone-delete-confirm")} >确认删除</button><button type="button" class="zone-action-btn" data-action="zone-delete-cancel" ?disabled=${this.zoneSaving} @click=${() => this._emit("zone-delete-cancel")} >保留</button></div>`
        : html`<button type="button" class="zone-action-btn danger" data-action="zone-delete-prompt" ?disabled=${this.zoneSaving} @click=${() => this._emit("zone-delete-prompt")} >${renderCardIcon("delete", 16)}<span>删除此区域</span></button>`
      : nothing}`;
  }

  private _zdb(draft: ZoneEditorDraft, includeFooter: boolean): TemplateResult {
    const wgs = computeDraftWgs84(draft.gcjLng, draft.gcjLat);
    const minRadius = draft.isHome ? 1 : 10;
    const sliderMin = draft.isHome ? 10 : 20;
    const sliderValue = Math.max(sliderMin, Math.min(2000, Math.round(draft.radius)));
    const iconVal = draft.icon.trim();
    const isCustomIcon =
      iconVal.length > 0 && !(ZONE_ICON_PRESETS as readonly string[]).includes(iconVal);
    const showCustomIcon = this._ciOpen || isCustomIcon;

    return html`<div class="detail-body" data-zone-editor=${draft.mode}>${this._rps("zone", "搜索高德地点定位圆心…")}<label class="zone-field"><span class="zone-field-label"><span>名称</span></span><input type="text" class="zone-input" data-zone-field="name" placeholder="例如：公司、学校、父母家" .value=${draft.name} @input=${(e: Event) =>
              this._emit("zone-draft-change", { name: (e.target as HTMLInputElement).value })} /></label><div class="zone-field"><span class="zone-field-label"><span>半径 (m)</span><span>${Math.round(draft.radius)} m</span></span><div class="zone-radius-row"><input type="range" class="zone-slider" data-zone-field="radius-slider" min=${String(sliderMin)} max="2000" step="10" .value=${String(sliderValue)} @pointerdown=${(e: Event) => e.stopPropagation()} @touchstart=${(e: Event) => e.stopPropagation()} @input=${(e: Event) => {
                const next = Number((e.target as HTMLInputElement).value);
                if (Number.isFinite(next)) {
                  this._emit("zone-draft-change", { radius: Math.max(minRadius, Math.round(next)) });
                }
              }} /><input type="number" class="zone-input" data-zone-field="radius-number" min=${String(minRadius)} max="50000" step="1" .value=${String(Math.round(draft.radius))} @input=${(e: Event) => {
                const raw = Number((e.target as HTMLInputElement).value);
                if (Number.isFinite(raw) && raw >= minRadius) {
                  this._emit("zone-draft-change", {
                    radius: Math.min(50_000, Math.round(raw)),
                  });
                }
              }} /></div></div>${draft.isHome
          ? nothing
          : html`<div class="zone-field"><span class="zone-field-label"><span>图标</span>${isCustomIcon
                  ? nothing
                  : html`<button type="button" class="link-toggle" data-action="toggle-custom-icon" @click=${() => {
                      this._ciOpen = !this._ciOpen;
                    }}>${this._ciOpen ? "收起代码" : "自定义代码"}</button>`}</span><div class="zone-icon-grid">${ZONE_ICON_PRESETS.map(
                    (preset) => html`<button type="button" class=${draft.icon === preset ? "zone-icon-btn active" : "zone-icon-btn"} data-zone-icon=${preset} aria-label=${preset} title=${preset} @click=${() => this._emit("zone-draft-change", { icon: preset })} >${renderSvgPath(resolveEntityIconPath(preset, "pin"), 18)}</button>`,
                  )}</div>${showCustomIcon
                  ? html`<input type="text" class="zone-input" data-zone-field="icon" placeholder="mdi:map-marker" .value=${draft.icon} @input=${(e: Event) =>
                      this._emit("zone-draft-change", { icon: (e.target as HTMLInputElement).value })} />`
                  : nothing}</div><label class="zone-check"><input type="checkbox" data-zone-field="passive" .checked=${draft.passive} @change=${(e: Event) =>
                    this._emit("zone-draft-change", {
                      passive: (e.target as HTMLInputElement).checked,
                    })} /><span>仅被动区域（不触发状态切换）</span></label>`}<div class="detail-meta-list"><div class="meta-row"><span class="meta-label">高德坐标 (GCJ-02)</span><span class="zone-mono">${draft.gcjLat.toFixed(6)}, ${draft.gcjLng.toFixed(6)}</span></div><div class="meta-row"><span class="meta-label">写入 HA (WGS-84)</span><span class="zone-mono" data-zone-wgs84>${wgs.wgsLat.toFixed(6)}, ${wgs.wgsLng.toFixed(6)}</span></div></div>${this.zoneError
          ? html`<div class="zone-error" data-zone-error>${this.zoneError}</div>`
          : nothing}${includeFooter ? html`<div class="zone-footer mobile">${this._zdf(draft)}</div>` : nothing}</div>`;
  }

  private _rc(selectedEntity: ParsedMapEntity | null, draft: ZoneEditorDraft | null): TemplateResult {
    if (draft || selectedEntity) {
      const badge = draft
        ? html`<div class="zone-badge" style="background:${draft.zoneColor}">${renderSvgPath(resolveEntityIconPath(draft.icon || undefined, draft.isHome ? "home" : "pin"), 15)}</div>`
        : this._av(selectedEntity!);
      const title = draft
        ? draft.name.trim() ||
          (draft.mode === "create" ? "新建地理围栏" : draft.isHome ? "编辑家区域" : "编辑地理围栏")
        : selectedEntity!.displayName;
      const sub = draft
        ? draft.mode === "create"
          ? "新建中"
          : "编辑中"
        : this._place(selectedEntity!).locationLabel || selectedEntity!.state;
      return html`<button type="button" class="collapsed-chip-btn" data-action="toggle-collapse" aria-label="展开侧边栏" title="展开详情" @click=${() => this._emit("sidebar-collapse-toggle")}>${badge}<span class="chip-text"><span class="chip-title">${title}</span>${sub ? html`<span class="chip-sub">${sub}</span>` : nothing}</span><span class="chip-chev">${renderCardIcon("sidebar", 16)}</span></button>`;
    }

    return html`<div class="collapsed-bar"><div class="segmented-track compact" role="tablist" aria-label="地图概览分类">${this.snapshot.availableTabs.map((tab) => {
      const active = this.activeTab === tab;
      return html`<button type="button" role="tab" class="tab-btn" data-tab=${tab} aria-selected=${String(active)} title=${active ? "展开列表" : `切换到${TAB_LABELS[tab]}`} @click=${() => (active ? this._emit("sidebar-collapse-toggle") : this._emit("tab-change", { tab }))}>${TAB_LABELS[tab]}</button>`;
    })}</div><button type="button" class="icon-action-btn compact" data-action="toggle-collapse" aria-label="展开侧边栏" title="展开列表" @click=${() => this._emit("sidebar-collapse-toggle")}>${renderCardIcon("sidebar", 17)}</button></div>`;
  }

  protected render() {
    const selectedEntity = this.selectedEntityId
      ? this.snapshot.allById.get(this.selectedEntityId) ?? null
      : null;
    const draft = this.zoneDraft;

    if (this.layoutMode === "desktop") {
      const isDetailOrEdit = Boolean(draft || selectedEntity);
      const isTab = this.deviceTier === "tablet";
      const expandedWidth = draft
        ? (isTab ? 320 : 336)
        : selectedEntity
          ? (isTab ? 372 : 412)
          : (isTab ? 288 : 304);
      const sidebarClasses = [
        "desktop-sidebar",
        this.sidebarCollapsed ? "collapsed" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return html`<aside class=${sidebarClasses} style=${this.sidebarCollapsed
            ? ""
            : `width: min(${expandedWidth}px, calc(100% - 24px));`} >${this.sidebarCollapsed
            ? this._rc(selectedEntity, draft)
            : html`<div class=${isDetailOrEdit ? "desktop-header detail" : "desktop-header"}><div class="desktop-tabs-wrap">${draft
                      ? this._zdh(draft)
                      : selectedEntity
                        ? this._dh(selectedEntity)
                        : this._rt()}</div><button type="button" class="collapse-pill-btn" data-action="toggle-collapse" aria-label="收起侧边栏" title="收起侧边栏" @click=${() => this._emit("sidebar-collapse-toggle")} >${renderCardIcon("sidebar", 18)}</button></div><div class=${draft ? "desktop-scroll" : "desktop-scroll split"}>${draft
                    ? this._zdb(draft, false)
                    : selectedEntity
                      ? this._db(selectedEntity)
                      : this._rl()}</div>${draft
                    ? html`<div class="zone-footer">${this._zdf(draft)}</div>`
                    : nothing}`}</aside>`;
    }

    return html`<div class=${this.sheetDetent === "full" ? "scrim visible" : "scrim"} @click=${this._scrim} ></div><amap-bottom-sheet data-theme=${this.darkMode ? "dark" : "light"} .detent=${this.sheetDetent} .containerHeight=${this.containerHeight} ><div slot="peek">${draft
            ? this._zdh(draft)
            : selectedEntity
              ? this._dh(selectedEntity)
              : this._rt()}</div>${draft
          ? this._zdb(draft, true)
          : selectedEntity
            ? this._db(selectedEntity)
            : this._rl()}</amap-bottom-sheet>`;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("amap-overview")) {
  customElements.define("amap-overview", AmapOverview);
}

declare global {
  interface HTMLElementTagNameMap {
    "amap-overview": AmapOverview;
  }
}
