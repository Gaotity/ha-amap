import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { formatCoordinateFallback } from "../amap/geocoder-service";
import type { ParsedEntitiesSnapshot, ParsedMapEntity } from "../data/entities";
import type { HistoryTrackPoint, ZoneActivityItem } from "../data/history";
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

const TAB_LABELS: Record<TabId, string> = {
  people: "人",
  devices: "设备",
  zones: "区域",
};

function selectAmapUrlForPlatform(
  targets: ReturnType<typeof buildNavigationTargets>,
): string {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/i.test(ua)) {
      return targets.amapIosUrl;
    }
    if (/Android/i.test(ua)) {
      return targets.amapAndroidUrl;
    }
  }
  return targets.amapWebUrl;
}

export class AmapOverview extends LitElement {
  static properties = {
    layoutMode: { type: String },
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
    geocodedAddresses: { type: Object },
    geocoderBudgetLocked: { type: Boolean },
    enableZoneEdit: { type: Boolean },
    zoneDraft: { type: Object },
    zoneSaving: { type: Boolean },
    zoneError: { type: String },
    zoneConfirmDelete: { type: Boolean },
  };

  static styles = css`
    :host {
      position: absolute;
      inset: 0;
      z-index: 4;
      pointer-events: none;
      display: block;
      font-family: inherit;
      --b: var(--ha-card-background, var(--card-background-color, #1c1c1c));
      --f: var(--primary-text-color, #e1e1e1);
      --s: var(--secondary-text-color, #9ca3af);
      --r: var(--divider-color, rgba(255, 255, 255, 0.1));
      --c: var(--secondary-background-color, #141414);
      --p: var(--card-background-color, #2a2a2a);
      --pf: #ffffff;
      --a: var(--secondary-background-color, #2b2d3a);
      --m: var(--secondary-background-color, rgba(255, 255, 255, 0.04));
      --h: 0 8px 28px rgba(0, 0, 0, 0.34);
    }

    :host([data-theme="light"]) {
      --b: var(--ha-card-background, var(--card-background-color, #ffffff));
      --f: var(--primary-text-color, #212121);
      --s: var(--secondary-text-color, #6b7280);
      --r: var(--divider-color, rgba(0, 0, 0, 0.1));
      --c: var(--secondary-background-color, #eef1f4);
      --p: #ffffff;
      --pf: #111827;
      --a: var(--secondary-background-color, #e5e7eb);
      --m: var(--secondary-background-color, #f3f4f6);
      --h: 0 8px 24px rgba(0, 0, 0, 0.14);
    }

    .desktop-sidebar {
      position: absolute;
      top: 12px;
      inset-inline-start: 12px;
      max-height: calc(100% - 24px);
      display: flex;
      flex-direction: column;
      border-radius: 16px;
      background: var(--b);
      color: var(--f);
      border: 1px solid var(--r);
      box-shadow: var(--h);
      pointer-events: auto;
      overflow: hidden;
      transition: width 200ms cubic-bezier(0.2, 0, 0, 1);
    }

    .desktop-sidebar.collapsed {
      width: auto !important;
      border-radius: 999px;
    }

    .desktop-header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 12px 8px;
      flex: 0 0 auto;
    }

    .desktop-sidebar.collapsed .desktop-header {
      padding: 6px 10px;
    }

    .desktop-tabs-wrap {
      flex: 1 1 auto;
      min-width: 0;
    }

    .collapse-pill-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 8px;
      border: 0;
      border-radius: 10px;
      background: transparent;
      color: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      flex: 0 0 auto;
    }

    .collapse-pill-btn:hover {
      background: rgba(127, 127, 127, 0.14);
    }

    .desktop-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior-y: contain;
    }

    .tabs-bar {
      padding: 0 12px 10px;
    }

    .desktop-header .tabs-bar {
      padding: 0;
    }

    .segmented-track {
      display: grid;
      grid-auto-flow: column;
      grid-auto-columns: 1fr;
      gap: 4px;
      padding: 4px;
      border-radius: 12px;
      background: var(--c);
    }

    .tab-btn {
      height: 34px;
      border: 0;
      border-radius: 9px;
      background: transparent;
      color: var(--s);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;
    }

    .tab-btn[aria-selected="true"] {
      background: var(--p);
      color: var(--pf);
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.2);
    }

    .entity-list {
      display: flex;
      flex-direction: column;
      padding: 2px 8px 12px;
      gap: 2px;
    }

    .entity-row {
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      padding: 8px;
      border: 0;
      border-radius: 12px;
      background: transparent;
      color: inherit;
      text-align: start;
      cursor: pointer;
      box-sizing: border-box;
    }

    .entity-row:hover {
      background: rgba(127, 127, 127, 0.12);
    }

    .entity-row.selected {
      background: rgba(3, 169, 244, 0.14);
    }

    .entity-row.dimmed {
      opacity: 0.48;
    }

    .avatar-box {
      width: 40px;
      height: 40px;
      border-radius: 10px;
      flex: 0 0 40px;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      background: var(--a);
      color: var(--f);
      font-size: 15px;
      font-weight: 600;
    }

    .avatar-box img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }

    .zone-badge {
      width: 40px;
      height: 40px;
      border-radius: 10px;
      flex: 0 0 40px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
    }

    .row-text {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .row-title {
      font-size: 14px;
      font-weight: 600;
      line-height: 1.25;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .row-subtitle {
      font-size: 12px;
      line-height: 1.25;
      color: var(--s);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .empty-state {
      padding: 20px 16px;
      text-align: center;
      font-size: 13px;
      color: var(--s);
    }

    .detail-header {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 4px 12px 10px;
    }

    .icon-action-btn {
      width: 34px;
      height: 34px;
      border: 0;
      border-radius: 10px;
      padding: 0;
      background: rgba(127, 127, 127, 0.14);
      color: inherit;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex: 0 0 34px;
    }

    .icon-action-btn:hover {
      background: rgba(127, 127, 127, 0.24);
    }

    .detail-body {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 4px 14px 16px;
    }

    .detail-meta-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 12px;
      border-radius: 12px;
      background: var(--m);
      font-size: 12px;
    }

    .meta-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .meta-label {
      color: var(--s);
    }

    .meta-hint {
      font-size: 11px;
      color: var(--s);
    }

    .nav-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .nav-btn {
      flex: 1 1 120px;
      min-height: 38px;
      padding: 8px 12px;
      border-radius: 10px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      box-sizing: border-box;
    }

    .nav-btn.amap {
      background: var(--primary-color, #03a9f4);
      color: #ffffff;
    }

    .scrim {
      position: absolute;
      inset: 0;
      z-index: 1;
      background: rgba(0, 0, 0, 0.24);
      opacity: 0;
      pointer-events: none;
      transition: opacity 220ms ease;
    }

    .scrim.visible {
      opacity: 1;
      pointer-events: auto;
    }

    .nav-btn.apple {
      background: rgba(127, 127, 127, 0.16);
      color: inherit;
    }

    .zone-toolbar {
      padding: 2px 12px 8px;
    }

    .zone-action-btn {
      width: 100%;
      min-height: 36px;
      padding: 6px 12px;
      border: 1px dashed var(--r);
      border-radius: 10px;
      background: var(--m);
      color: inherit;
      font-size: 13px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      box-sizing: border-box;
    }

    .zone-action-btn:hover {
      background: rgba(3, 169, 244, 0.12);
      border-color: var(--primary-color, #03a9f4);
    }

    .zone-action-btn.solid {
      border: 0;
      background: rgba(3, 169, 244, 0.16);
      color: var(--primary-color, #03a9f4);
    }

    .zone-action-btn.primary {
      border: 0;
      background: var(--primary-color, #03a9f4);
      color: #ffffff;
    }

    .zone-action-btn.danger {
      border: 0;
      background: rgba(239, 68, 68, 0.16);
      color: #ef4444;
    }

    .zone-action-btn.danger-solid {
      border: 0;
      background: #ef4444;
      color: #ffffff;
    }

    .zone-action-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .zone-field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
    }

    .zone-field-label {
      display: flex;
      align-items: center;
      justify-content: space-between;
      color: var(--s);
      font-weight: 600;
    }

    .zone-input {
      width: 100%;
      min-height: 36px;
      padding: 6px 10px;
      border-radius: 10px;
      border: 1px solid var(--r);
      background: var(--m);
      color: inherit;
      font: inherit;
      font-size: 13px;
      box-sizing: border-box;
    }

    .zone-radius-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 88px;
      gap: 8px;
      align-items: center;
    }

    .zone-slider {
      width: 100%;
      margin: 0;
      accent-color: var(--primary-color, #03a9f4);
      touch-action: none;
      cursor: pointer;
    }

    .zone-icon-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .zone-icon-btn {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      border: 1px solid var(--r);
      background: var(--m);
      color: inherit;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
    }

    .zone-icon-btn.active {
      background: var(--primary-color, #03a9f4);
      border-color: var(--primary-color, #03a9f4);
      color: #ffffff;
    }

    .zone-check {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--f);
      cursor: pointer;
    }

    .zone-error {
      padding: 8px 10px;
      border-radius: 10px;
      background: rgba(239, 68, 68, 0.14);
      color: #ef4444;
      font-size: 12px;
      line-height: 1.4;
    }

    .zone-btn-row {
      display: flex;
      gap: 8px;
    }

    .zone-btn-row > button {
      flex: 1 1 0;
    }

    .zone-mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
    }
  `;

  layoutMode: OverviewLayoutMode = "mobile";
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
  geocodedAddresses: Record<string, string> = {};
  geocoderBudgetLocked = false;
  enableZoneEdit = false;
  zoneDraft: ZoneEditorDraft | null = null;
  zoneSaving = false;
  zoneError: string | null = null;
  zoneConfirmDelete = false;

  private _so?: ResizeObserver;
  private _sw = 0;
  private _sh = 0;
  private _sc = false;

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
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("darkMode")) {
      this.setAttribute("data-theme", this.darkMode ? "dark" : "light");
    }

    if (
      changed.has("layoutMode") ||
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
        emitCurrent(
          entry?.contentRect.width ?? sidebar.offsetWidth,
          entry?.contentRect.height ?? sidebar.offsetHeight,
        );
      });
      this._so.observe(sidebar);
    }

    emitCurrent(
      sidebar.offsetWidth ||
        (this.zoneDraft || this.selectedEntityId || this.snapshot.hasStandaloneDevices ? 360 : 300),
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

    const rawAddress = this.geocodedAddresses?.[entity.entityId];
    const geocoded = typeof rawAddress === "string" ? rawAddress.trim() : "";
    if (geocoded) {
      return {
        locationLabel: geocoded,
        subtitle: entity.relativeTime ? `${geocoded} · ${entity.relativeTime}` : geocoded,
        isBudgetFallback: false,
      };
    }

    if (
      this.geocoderBudgetLocked &&
      entity.hasLocation &&
      entity.gcjLng !== null &&
      entity.gcjLat !== null
    ) {
      const coords = formatCoordinateFallback(entity.gcjLng, entity.gcjLat);
      if (coords) {
        return {
          locationLabel: coords,
          subtitle: entity.relativeTime ? `${coords} · ${entity.relativeTime}` : coords,
          isBudgetFallback: true,
        };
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
      return html`
        <div class="zone-badge" style="background: ${entity.zoneColor}">
          ${renderSvgPath(iconPath, 20)}
        </div>
      `;
    }

    if (entity.domain === "device_tracker") {
      const iconPath = resolveEntityIconPath(entity.icon ?? undefined, "radar");
      return html`
        <div class="avatar-box">
          ${renderSvgPath(iconPath, 20)}
        </div>
      `;
    }

    if (entity.entityPicture) {
      return html`
        <div class="avatar-box">
          <img src=${entity.entityPicture} alt=${entity.displayName} />
        </div>
      `;
    }

    const initial = entity.displayName.slice(0, 1) || "人";
    return html`<div class="avatar-box">${initial}</div>`;
  }

  private _rt(): TemplateResult {
    return html`
      <div class="tabs-bar">
        <div class="segmented-track" role="tablist" aria-label="地图概览分类">
          ${this.snapshot.availableTabs.map(
            (tab) => html`
              <button
                type="button"
                role="tab"
                class="tab-btn"
                data-tab=${tab}
                aria-selected=${String(this.activeTab === tab)}
                @click=${() => this._emit("tab-change", { tab })}
              >
                ${TAB_LABELS[tab]}
              </button>
            `,
          )}
        </div>
      </div>
    `;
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

    return html`
      ${canCreateZone
        ? html`
            <div class="zone-toolbar">
              <button
                type="button"
                class="zone-action-btn"
                data-action="zone-create"
                @click=${() => this._emit("zone-create-start")}
              >
                ${renderCardIcon("plus", 16)}
                <span>新建地理围栏</span>
              </button>
            </div>
          `
        : nothing}
      ${items.length === 0
        ? html`<div class="empty-state">暂无可显示实体</div>`
        : html`
            <div class="entity-list" role="list">
              ${items.map((entity) => {
                const isDimmed = this.isPanel && !entity.hasLocation;
                const isSelected = entity.entityId === this.selectedEntityId;
                const classes = [
                  "entity-row",
                  isSelected ? "selected" : "",
                  isDimmed ? "dimmed" : "",
                ]
                  .filter(Boolean)
                  .join(" ");

                const display = this._place(entity);

                return html`
                  <button
                    type="button"
                    role="listitem"
                    class=${classes}
                    data-entity-id=${entity.entityId}
                    data-located=${String(entity.hasLocation)}
                    @click=${() => this._emit("select-entity", { entityId: entity.entityId })}
                  >
                    ${this._av(entity)}
                    <div class="row-text">
                      <div class="row-title">${entity.displayName}</div>
                      <div class="row-subtitle">${display.subtitle || entity.state}</div>
                    </div>
                  </button>
                `;
              })}
            </div>
          `}
    `;
  }

  private _dh(entity: ParsedMapEntity): TemplateResult {
    const display = this._place(entity);
    return html`
      <div class="detail-header">
        <button
          type="button"
          class="icon-action-btn"
          data-action="back"
          aria-label="返回列表"
          title="返回列表"
          @click=${() => this._emit("back-to-list")}
        >
          ${renderCardIcon("back", 18)}
        </button>
        ${this._av(entity)}
        <div class="row-text">
          <div class="row-title">${entity.displayName}</div>
          <div class="row-subtitle">${display.subtitle || entity.state}</div>
        </div>
        ${this.isAdmin
          ? html`
              <button
                type="button"
                class="icon-action-btn"
                data-action="entity-settings"
                aria-label="实体设置"
                title="实体设置"
                @click=${() => this._emit("hass-more-info", { entityId: entity.entityId, view: "settings" })}
              >
                ${renderCardIcon("settings", 18)}
              </button>
            `
          : nothing}
      </div>
    `;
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

    return html`
      <div class="detail-body" data-detail-entity=${entity.entityId}>
        <div class="detail-meta-list">
          <div class="meta-row">
            <span class="meta-label">状态</span>
            <span>${display.locationLabel || entity.state}</span>
          </div>
          ${display.isBudgetFallback
            ? html`
                <div class="meta-hint" data-geocoder-fallback="locked">
                  逆地理已降级（今日配额保护）
                </div>
              `
            : nothing}
          ${entity.relativeTime
            ? html`
                <div class="meta-row">
                  <span class="meta-label">更新时间</span>
                  <span>${entity.relativeTime}</span>
                </div>
              `
            : nothing}
          ${entity.gpsAccuracy !== null
            ? html`
                <div class="meta-row">
                  <span class="meta-label">定位精度</span>
                  <span>${Math.round(entity.gpsAccuracy)} m</span>
                </div>
              `
            : nothing}
          ${entity.batteryLevel !== null
            ? html`
                <div class="meta-row">
                  <span class="meta-label">电量</span>
                  <span>${Math.round(entity.batteryLevel)}%</span>
                </div>
              `
            : nothing}
          ${entity.domain === "zone"
            ? html`
                <div class="meta-row">
                  <span class="meta-label">区域半径</span>
                  <span>${Math.round(entity.radius)} m</span>
                </div>
                ${this.isAdmin && this.enableZoneEdit && entity.entityId !== "zone.home" && entity.editable === false
                  ? html`
                      <div class="meta-row" data-zone-readonly="yaml">
                        <span class="meta-label">配置来源</span>
                        <span>YAML（只读）</span>
                      </div>
                    `
                  : nothing}
              `
            : nothing}
        </div>

        ${entity.domain === "zone" &&
        this.isAdmin &&
        this.enableZoneEdit &&
        (entity.entityId === "zone.home" || entity.editable !== false)
          ? html`
              <button
                type="button"
                class="zone-action-btn solid"
                data-action="zone-edit"
                @click=${() => this._emit("zone-edit-start", { entityId: entity.entityId })}
              >
                ${renderCardIcon("edit", 16)}
                <span>${entity.entityId === "zone.home" ? "编辑家区域" : "编辑地理围栏"}</span>
              </button>
            `
          : nothing}

        ${targets
          ? html`
              <div class="nav-actions">
                ${showAmap
                  ? html`
                      <a
                        class="nav-btn amap"
                        data-nav="amap"
                        href=${selectAmapUrlForPlatform(targets)}
                        data-web-url=${targets.amapWebUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        ${renderCardIcon("navigation", 16)}
                        <span>高德地图导航</span>
                      </a>
                    `
                  : nothing}
                ${showApple
                  ? html`
                      <a
                        class="nav-btn apple"
                        data-nav="apple"
                        href=${targets.appleMapsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        ${renderCardIcon("pin", 16)}
                        <span>Apple Maps</span>
                      </a>
                    `
                  : nothing}
              </div>
            `
          : html`<div class="empty-state">暂无有效坐标位置</div>`}

        ${this.hoursToShow > 0
          ? html`
              <amap-timeline
                .entityId=${entity.entityId}
                .hoursToShow=${this.hoursToShow}
                .loading=${this.historyLoading}
                .error=${this.historyError}
                .points=${this.historyPoints}
                .zoneActivity=${this.zoneActivity}
                .isZone=${entity.domain === "zone"}
                .darkMode=${this.darkMode}
              ></amap-timeline>
            `
          : nothing}
      </div>
    `;
  }

  private _zdh(draft: ZoneEditorDraft): TemplateResult {
    const iconPath = resolveEntityIconPath(draft.icon || undefined, draft.isHome ? "home" : "pin");
    const title =
      draft.mode === "create"
        ? "新建地理围栏"
        : draft.isHome
          ? "编辑家区域"
          : "编辑地理围栏";
    return html`
      <div class="detail-header" data-zone-editor-header=${draft.mode}>
        <button
          type="button"
          class="icon-action-btn"
          data-action="zone-cancel"
          aria-label="取消编辑"
          title="取消编辑"
          ?disabled=${this.zoneSaving}
          @click=${() => this._emit("zone-cancel")}
        >
          ${renderCardIcon("back", 18)}
        </button>
        <div class="zone-badge" style="background: ${draft.zoneColor}">
          ${renderSvgPath(iconPath, 20)}
        </div>
        <div class="row-text">
          <div class="row-title">${title}</div>
          <div class="row-subtitle">拖拽圆心或边缘，也可点击地图选点</div>
        </div>
      </div>
    `;
  }

  private _zdb(draft: ZoneEditorDraft): TemplateResult {
    const wgs = computeDraftWgs84(draft.gcjLng, draft.gcjLat);
    const minRadius = draft.isHome ? 1 : 10;
    const sliderMin = draft.isHome ? 10 : 20;
    const sliderValue = Math.max(sliderMin, Math.min(2000, Math.round(draft.radius)));
    const canSave = !this.zoneSaving && draft.name.trim().length > 0;

    return html`
      <div class="detail-body" data-zone-editor=${draft.mode}>
        <label class="zone-field">
          <span class="zone-field-label"><span>名称</span></span>
          <input
            type="text"
            class="zone-input"
            data-zone-field="name"
            placeholder="例如：公司、学校、父母家"
            .value=${draft.name}
            @input=${(e: Event) =>
              this._emit("zone-draft-change", { name: (e.target as HTMLInputElement).value })}
          />
        </label>

        <div class="zone-field">
          <span class="zone-field-label">
            <span>半径 (m)</span>
            <span>${Math.round(draft.radius)} m</span>
          </span>
          <div class="zone-radius-row">
            <input
              type="range"
              class="zone-slider"
              data-zone-field="radius-slider"
              min=${String(sliderMin)}
              max="2000"
              step="10"
              .value=${String(sliderValue)}
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @touchstart=${(e: Event) => e.stopPropagation()}
              @input=${(e: Event) => {
                const next = Number((e.target as HTMLInputElement).value);
                if (Number.isFinite(next)) {
                  this._emit("zone-draft-change", { radius: Math.max(minRadius, Math.round(next)) });
                }
              }}
            />
            <input
              type="number"
              class="zone-input"
              data-zone-field="radius-number"
              min=${String(minRadius)}
              max="50000"
              step="1"
              .value=${String(Math.round(draft.radius))}
              @input=${(e: Event) => {
                const raw = Number((e.target as HTMLInputElement).value);
                if (Number.isFinite(raw) && raw >= minRadius) {
                  this._emit("zone-draft-change", {
                    radius: Math.min(50_000, Math.round(raw)),
                  });
                }
              }}
            />
          </div>
        </div>

        ${draft.isHome
          ? nothing
          : html`
              <div class="zone-field">
                <span class="zone-field-label"><span>图标</span></span>
                <div class="zone-icon-grid">
                  ${ZONE_ICON_PRESETS.map(
                    (preset) => html`
                      <button
                        type="button"
                        class=${draft.icon === preset ? "zone-icon-btn active" : "zone-icon-btn"}
                        data-zone-icon=${preset}
                        aria-label=${preset}
                        title=${preset}
                        @click=${() => this._emit("zone-draft-change", { icon: preset })}
                      >
                        ${renderSvgPath(resolveEntityIconPath(preset, "pin"), 18)}
                      </button>
                    `,
                  )}
                </div>
                <input
                  type="text"
                  class="zone-input"
                  data-zone-field="icon"
                  placeholder="mdi:map-marker"
                  .value=${draft.icon}
                  @input=${(e: Event) =>
                    this._emit("zone-draft-change", { icon: (e.target as HTMLInputElement).value })}
                />
              </div>

              <label class="zone-check">
                <input
                  type="checkbox"
                  data-zone-field="passive"
                  .checked=${draft.passive}
                  @change=${(e: Event) =>
                    this._emit("zone-draft-change", {
                      passive: (e.target as HTMLInputElement).checked,
                    })}
                />
                <span>仅被动区域（不触发状态切换）</span>
              </label>
            `}

        <div class="detail-meta-list">
          <div class="meta-row">
            <span class="meta-label">高德坐标 (GCJ-02)</span>
            <span class="zone-mono">${draft.gcjLat.toFixed(6)}, ${draft.gcjLng.toFixed(6)}</span>
          </div>
          <div class="meta-row">
            <span class="meta-label">写入 HA (WGS-84)</span>
            <span class="zone-mono" data-zone-wgs84>${wgs.wgsLat.toFixed(6)}, ${wgs.wgsLng.toFixed(6)}</span>
          </div>
        </div>

        ${this.zoneError
          ? html`<div class="zone-error" data-zone-error>${this.zoneError}</div>`
          : nothing}

        <div class="zone-btn-row">
          <button
            type="button"
            class="zone-action-btn primary"
            data-action="zone-save"
            ?disabled=${!canSave}
            @click=${() => this._emit("zone-save")}
          >
            ${this.zoneSaving ? "保存中…" : "保存"}
          </button>
          <button
            type="button"
            class="zone-action-btn"
            data-action="zone-cancel"
            ?disabled=${this.zoneSaving}
            @click=${() => this._emit("zone-cancel")}
          >
            取消
          </button>
        </div>

        ${draft.mode === "edit" && !draft.isHome
          ? this.zoneConfirmDelete
            ? html`
                <div class="zone-btn-row">
                  <button
                    type="button"
                    class="zone-action-btn danger-solid"
                    data-action="zone-delete-confirm"
                    ?disabled=${this.zoneSaving}
                    @click=${() => this._emit("zone-delete-confirm")}
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    class="zone-action-btn"
                    data-action="zone-delete-cancel"
                    ?disabled=${this.zoneSaving}
                    @click=${() => this._emit("zone-delete-cancel")}
                  >
                    保留
                  </button>
                </div>
              `
            : html`
                <button
                  type="button"
                  class="zone-action-btn danger"
                  data-action="zone-delete-prompt"
                  ?disabled=${this.zoneSaving}
                  @click=${() => this._emit("zone-delete-prompt")}
                >
                  ${renderCardIcon("delete", 16)}
                  <span>删除此区域</span>
                </button>
              `
          : nothing}
      </div>
    `;
  }

  protected render() {
    const selectedEntity = this.selectedEntityId
      ? this.snapshot.allById.get(this.selectedEntityId) ?? null
      : null;
    const draft = this.zoneDraft;

    if (this.layoutMode === "desktop") {
      const isDetailOrEdit = Boolean(draft || selectedEntity);
      const expandedWidth = isDetailOrEdit || this.snapshot.hasStandaloneDevices ? 360 : 300;
      const collapsedLabel = draft
        ? draft.name.trim() || (draft.mode === "create" ? "新建区域" : "编辑区域")
        : selectedEntity
          ? selectedEntity.displayName
          : TAB_LABELS[this.activeTab];
      const sidebarClasses = [
        "desktop-sidebar",
        this.sidebarCollapsed ? "collapsed" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return html`
        <aside
          class=${sidebarClasses}
          style=${this.sidebarCollapsed
            ? ""
            : `width: min(${expandedWidth}px, calc(100% - 24px));`}
        >
          ${this.sidebarCollapsed
            ? html`
                <div class="desktop-header">
                  <button
                    type="button"
                    class="collapse-pill-btn"
                    data-action="toggle-collapse"
                    aria-label="展开侧边栏"
                    @click=${() => this._emit("sidebar-collapse-toggle")}
                  >
                    <span>${collapsedLabel}</span>
                    ${renderCardIcon("collapseRight", 18)}
                  </button>
                </div>
              `
            : html`
                <div class="desktop-header">
                  <div class="desktop-tabs-wrap">
                    ${draft
                      ? this._zdh(draft)
                      : selectedEntity
                        ? this._dh(selectedEntity)
                        : this._rt()}
                  </div>
                  <button
                    type="button"
                    class="collapse-pill-btn"
                    data-action="toggle-collapse"
                    aria-label="收起侧边栏"
                    title="收起侧边栏"
                    @click=${() => this._emit("sidebar-collapse-toggle")}
                  >
                    ${renderCardIcon("collapseLeft", 18)}
                  </button>
                </div>
                <div class="desktop-scroll">
                  ${draft
                    ? this._zdb(draft)
                    : selectedEntity
                      ? this._db(selectedEntity)
                      : this._rl()}
                </div>
              `}
        </aside>
      `;
    }

    return html`
      <div
        class=${this.sheetDetent === "full" ? "scrim visible" : "scrim"}
        @click=${this._scrim}
      ></div>
      <amap-bottom-sheet
        .detent=${this.sheetDetent}
        .containerHeight=${this.containerHeight}
      >
        <div slot="peek">
          ${draft
            ? this._zdh(draft)
            : selectedEntity
              ? this._dh(selectedEntity)
              : this._rt()}
        </div>
        ${draft
          ? this._zdb(draft)
          : selectedEntity
            ? this._db(selectedEntity)
            : this._rl()}
      </amap-bottom-sheet>
    `;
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
