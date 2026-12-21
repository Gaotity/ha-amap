import type { ParsedEntitiesSnapshot, ParsedMapEntity } from "../data/entities";
import type { HistoryTrackPoint, PlaybackSample, TrackSegment } from "../data/history";
import {
  clampFocusZoom,
  computeCompensatedCenter,
  computeFitViewAvoid,
  computeViewportOffsetsForLayout,
  FOCUS_MAX_ZOOM,
  type CameraLayoutMode,
  type ViewportOffsets
} from "../geo/camera-math";
import { haversineDistanceMeters } from "../geo/coord-transform";
import { ICON_PATHS, resolveEntityIconPath } from "../icons";
import type {
  AMapCircle,
  AMapCircleEditor,
  AMapMap,
  AMapMarker,
  AMapMarkerCluster,
  AMapMarkerClusterDataItem,
  AMapNamespace,
  AMapOverlay,
  AMapPixel,
  AMapTileLayer
} from "../types/amap";
import type { LayerVisibility, ResolvedHaAmapCardConfig, TabId, ViewMode } from "../types/config";
import {
  mapInitCircuitBreaker,
  type CircuitBreakerSnapshot,
  type InitTrigger,
  type MapInitCircuitBreaker,
  type MapInitErrorInfo
} from "./circuit-breaker";
import { attachWebGLContextLossHandlers, destroyAmapInstance } from "./lifecycle";
import { loadAllowedPlugins, type PluginAllowlistContext } from "./plugin-allowlist";
import { ensureAMapLoaded } from "./sdk-loader";
import { AmapTrackLayer, type PlaybackMarkerOptions, type TrackAnchorInput } from "./track-layer";

const DEFAULT_CENTER: [number, number] = [116.397428, 39.90923];

export interface AmapRendererCallbacks {
  onSelectEntity?: (entityId: string) => void;
  onCircuitStateChange?: (snapshot: CircuitBreakerSnapshot) => void;
  onMapReady?: () => void;
  onMapError?: (error: Error) => void;
  onContextLost?: () => void;
  onZoomChange?: (zoom: number) => void;
  onUserPan?: () => void;
  onUserZoom?: () => void;
  onUserMapInteraction?: () => void;
  onTrackAnchorClick?: (point: HistoryTrackPoint) => void;
  onZoneDraftGeometryChange?: (geometry: { gcjLng: number; gcjLat: number; radius: number }) => void;
}

export interface AmapRendererInitOptions {
  lightHost: HTMLElement;
  amapKey: string;
  securityJsCode?: string;
  serviceHost?: string;
  mapStyle: string;
  viewMode: ViewMode;
  zoom: number;
  center?: [number, number];
  layers?: LayerVisibility;
  clusterMarkers: boolean;
  pluginContext?: PluginAllowlistContext;
  trigger?: InitTrigger;
}

export interface RenderEntitiesParams {
  snapshot: ParsedEntitiesSnapshot;
  activeTab: TabId;
  selectedEntityId: string | null;
  editingZoneEntityId?: string | null;
  config: Pick<ResolvedHaAmapCardConfig, "show_zone_radius" | "cluster_markers" | "theme_mode">;
  isDark: boolean;
}

export interface ZoneDraftRenderParams {
  sessionKey: string;
  entityId: string | null;
  gcjLng: number;
  gcjLat: number;
  radius: number;
  zoneColor: string;
  icon: string;
  isHome: boolean;
  isDark?: boolean;
}

export interface FitAllParams {
  snapshot: ParsedEntitiesSnapshot;
  activeTab: TabId;
  layoutMode: CameraLayoutMode;
  halfHeight?: number;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  fitZones: boolean;
  immediately?: boolean;
}

export interface FocusEntityParams {
  layoutMode: CameraLayoutMode;
  sheetVisibleHeight?: number;
  halfHeight?: number;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  viewportOffsets?: ViewportOffsets;
  zoom?: number;
  immediately?: boolean;
  durationMs?: number;
  smooth?: boolean;
}

function toFailureInfo(error: unknown): MapInitErrorInfo {
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    return {
      infocode:
        typeof record.infocode === "string" || typeof record.infocode === "number"
          ? record.infocode
          : undefined,
      info: typeof record.info === "string" ? record.info : undefined,
      message: typeof record.message === "string" ? record.message : String(error)
    };
  }
  return { message: String(error) };
}

function createSvgElement(pathData: string, size: number, color: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathData);
  path.setAttribute("fill", color);
  svg.appendChild(path);
  return svg;
}

function createMarkerPixel(amap: AMapNamespace, x: number, y: number): AMapPixel {
  if (typeof amap.Pixel === "function") {
    return new amap.Pixel(x, y);
  }
  return { x, y, getX: () => x, getY: () => y };
}

const tryDo = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // Ignore errors during overlay removal or editor close.
  }
};
const isLoc = (e: ParsedMapEntity | null | undefined): e is ParsedMapEntity =>
  Boolean(e?.hasLocation && e.gcjLng !== null && e.gcjLat !== null);

const FLEX_CTR = "display:flex;align-items:center;justify-content:center;box-sizing:border-box;";
const mkBox = (cls: string, entity: ParsedMapEntity, cssText: string): HTMLElement => {
  const root = document.createElement("div");
  root.className = cls;
  root.setAttribute("data-entity-id", entity.entityId);
  root.title = entity.displayName;
  root.style.cssText = cssText;
  return root;
};
const shd = (isDark: boolean): string =>
  isDark ? "0 2px 8px rgba(0,0,0,0.42)" : "0 2px 8px rgba(15,23,42,0.18)";

export function buildPersonAvatarContent(
  entity: ParsedMapEntity,
  selected: boolean,
  isDark: boolean,
  size = 34,
  stacked = false
): HTMLElement {
  const border = selected
    ? "2px solid #38bdf8"
    : stacked
      ? `1.5px solid ${isDark ? "#181a20" : "#ffffff"}`
      : `1px solid ${isDark ? "rgba(255,255,255,0.22)" : "rgba(15,23,42,0.14)"}`;
  const root = mkBox(
    "ha-amap-marker ha-amap-marker-person",
    entity,
    `width:${size}px;height:${size}px;border-radius:10px;${FLEX_CTR}overflow:hidden;cursor:pointer;font-size:13px;font-weight:600;user-select:none;background:${isDark ? "#1f2430" : "#ffffff"};color:${isDark ? "#f3f4f6" : "#111827"};border:${border};box-shadow:${shd(isDark)}`
  );

  if (entity.entityPicture) {
    const img = document.createElement("img");
    img.src = entity.entityPicture;
    img.alt = entity.displayName;
    img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;";
    root.appendChild(img);
  } else {
    root.textContent = entity.displayName.slice(0, 1) || "人";
  }

  return root;
}

export function buildDeviceMarkerContent(
  entity: ParsedMapEntity,
  selected: boolean,
  isDark: boolean
): HTMLElement {
  const border = selected
    ? "2px solid #38bdf8"
    : `1px solid ${isDark ? "rgba(255,255,255,0.2)" : "rgba(15,23,42,0.14)"}`;
  const root = mkBox(
    "ha-amap-marker ha-amap-marker-device",
    entity,
    `width:32px;height:32px;border-radius:10px;${FLEX_CTR}cursor:pointer;background:${isDark ? "#1e293b" : "#ffffff"};border:${border};box-shadow:${shd(isDark)}`
  );
  root.appendChild(createSvgElement(resolveEntityIconPath(entity.icon ?? undefined, "radar"), 18, isDark ? "#38bdf8" : "#0284c7"));
  return root;
}

export function buildZoneMarkerContent(
  entity: ParsedMapEntity,
  selected: boolean,
  isDark = true
): HTMLElement {
  const border = selected
    ? "1.5px solid rgba(255,255,255,0.94)"
    : `1.5px solid ${isDark ? "rgba(255,255,255,0.24)" : "rgba(255,255,255,0.9)"}`;
  const shadow = selected
    ? `0 0 0 3px ${entity.zoneColor}47,0 4px 12px rgba(0,0,0,0.42)`
    : "0 3px 10px rgba(0,0,0,0.32)";
  const root = mkBox(
    "ha-amap-marker ha-amap-marker-zone",
    entity,
    `width:30px;height:30px;border-radius:9px;${FLEX_CTR}cursor:pointer;background:${entity.zoneColor};border:${border};box-shadow:${shadow}`
  );
  const fallback = entity.entityId === "zone.home" ? "home" : "pin";
  root.appendChild(createSvgElement(resolveEntityIconPath(entity.icon ?? undefined, fallback), 18, "#ffffff"));
  return root;
}

export function buildZoneOccupantsStackContent(
  occupants: ParsedMapEntity[],
  selectedEntityId: string | null,
  isDark: boolean,
  onSelectEntity?: (entityId: string) => void
): HTMLElement {
  if (occupants.length === 1) {
    const first = occupants[0]!;
    const item = buildPersonAvatarContent(
      first,
      first.entityId === selectedEntityId,
      isDark,
      30,
      false
    );
    item.classList.add("ha-amap-zone-occupants");
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      onSelectEntity?.(first.entityId);
    });
    return item;
  }

  const container = document.createElement("div");
  container.className = "ha-amap-zone-occupants";
  container.style.cssText = "display:inline-flex;align-items:center";

  occupants.slice(0, 3).forEach((person, index) => {
    const item = buildPersonAvatarContent(
      person,
      person.entityId === selectedEntityId,
      isDark,
      28,
      true
    );
    if (index > 0) {
      item.style.marginLeft = "-6px";
    }
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      onSelectEntity?.(person.entityId);
    });
    container.appendChild(item);
  });

  if (occupants.length > 3) {
    const extra = document.createElement("div");
    extra.textContent = `+${occupants.length - 3}`;
    extra.style.cssText = `margin-left:-4px;padding:0 6px;height:24px;border-radius:8px;${FLEX_CTR}font-size:11px;font-weight:700;background:${isDark ? "#1f2430" : "#ffffff"};border:1.5px solid ${isDark ? "#181a20" : "#ffffff"};box-shadow:${shd(isDark)};color:${isDark ? "#e5e7eb" : "#1f2937"}`;
    container.appendChild(extra);
  }

  return container;
}

export function buildClusterBubbleContent(count: number, isDark: boolean): HTMLElement {
  const bubble = document.createElement("div");
  bubble.className = "ha-amap-cluster-bubble";
  bubble.textContent = String(count);
  bubble.style.cssText = `min-width:34px;height:34px;padding:0 8px;border-radius:17px;${FLEX_CTR}font-size:13px;font-weight:700;cursor:pointer;background:${isDark ? "#38bdf8" : "#0284c7"};color:#ffffff;border:1.5px solid rgba(255,255,255,0.85);box-shadow:0 2px 8px rgba(0,0,0,0.32)`;
  return bubble;
}

/**
 * Computes a pulled-back cruise zoom for smooth trajectory playback.
 */
export function computePlaybackCruiseZoom(
  points: Array<[number, number]>,
  currentZoom: number
): number {
  if (points.length === 0) {
    return currentZoom;
  }
  let minLng = points[0]![0];
  let maxLng = minLng;
  let minLat = points[0]![1];
  let maxLat = minLat;
  for (let i = 1; i < points.length; i += 1) {
    const [lng, lat] = points[i]!;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const diag = haversineDistanceMeters(minLng, minLat, maxLng, maxLat);
  const target = diag >= 12_000 ? 13.8 : diag >= 5_000 ? 14.3 : diag >= 2_000 ? 14.7 : 15.0;
  const zoom = Number.isFinite(currentZoom) ? currentZoom : target;
  return zoom > target ? target : Math.max(zoom, target - 0.8);
}

/**
 * Manages the AMap JS API 2.0 map instance, layers, markers, circles, and camera actions.
 */
export class AmapMapRenderer {
  private readonly _cb: MapInitCircuitBreaker;
  private readonly _ck: AmapRendererCallbacks;
  private readonly _tl = new AmapTrackLayer();

  private _am: AMapNamespace | null = null;
  private _mp: AMapMap | null = null;
  private _lh: HTMLElement | null = null;

  private _ov: AMapOverlay[] = [];
  private _ef: AMapOverlay[] = [];
  private _zf: AMapOverlay[] = [];
  private _cl: AMapMarkerCluster | null = null;
  private _ce: AMapCircleEditor | null = null;
  private _cp: Array<[number, number]> = [];
  private _dk: string | null = null;
  private _dc: AMapCircle | null = null;
  private _dm: AMapMarker | null = null;
  private _drh: HTMLElement | null = null;
  private _drp: HTMLSpanElement | null = null;
  private _ddk = true;
  private _dh: ((event?: unknown) => void) | null = null;
  private _de: Array<() => void> = [];
  private _dg = 0;

  private _sl: AMapTileLayer | null = null;
  private _rl: AMapTileLayer | null = null;
  private _tr: AMapTileLayer | null = null;
  private _al: LayerVisibility = {
    satellite: false,
    road_net: false,
    traffic: false
  };

  private _cs: string | null = null;
  private _ns: string | null = null;
  private _nl: LayerVisibility | null = null;
  private _vm: ViewMode = "2D";
  private _ch: Array<() => void> = [];
  private _ig = 0;
  private _lp = 0;
  private _fc: [number, number] | null = null;
  private _ft = 0;

  constructor(
    callbacks: AmapRendererCallbacks = {},
    circuitBreaker: MapInitCircuitBreaker = mapInitCircuitBreaker
  ) {
    this._ck = callbacks;
    this._cb = circuitBreaker;
  }

  getMap(): AMapMap | null {
    return this._mp;
  }

  getAmapNamespace(): AMapNamespace | null {
    return this._am;
  }

  isInitialized(): boolean {
    return this._mp !== null;
  }

  setTrack(segments: TrackSegment[], anchors?: TrackAnchorInput[], isDark?: boolean): void {
    this._tl.setTrack(this._am, this._mp, segments, anchors, isDark, this._ck.onTrackAnchorClick);
  }

  updateTrackStyles(segments: TrackSegment[]): void {
    this._tl.updateSegmentStyles(segments);
  }

  fitTrackLeg(legIndex: number, params: Omit<FitAllParams, "snapshot" | "activeTab" | "fitZones">): boolean {
    if (!this._mp) {
      return false;
    }
    const overlays = this._tl.getPolylinesForLeg(legIndex);
    if (overlays.length === 0) {
      return false;
    }
    const avoid = computeFitViewAvoid({
      layoutMode: params.layoutMode,
      halfHeight: params.halfHeight,
      sidebarWidth: params.sidebarWidth,
      sidebarCollapsed: params.sidebarCollapsed,
    });
    this._mp.setFitView(overlays, Boolean(params.immediately), avoid, FOCUS_MAX_ZOOM);
    return true;
  }

  setPlaybackPoint(sample: PlaybackSample | null, options?: PlaybackMarkerOptions): void {
    this._tl.setPlaybackSample(this._am, this._mp, sample, options);
  }

  clearTrack(): void {
    this._tl.clear(this._mp);
    this.clearZoneDraft();
  }

  async init(options: AmapRendererInitOptions): Promise<boolean> {
    const trigger = options.trigger ?? "mount";
    if (!this._cb.canAttemptInit(trigger)) {
      this._ck.onCircuitStateChange?.(this._cb.getSnapshot());
      return false;
    }

    if (!this._cb.recordAttempt(trigger)) {
      this._ck.onCircuitStateChange?.(this._cb.getSnapshot());
      return false;
    }

    const generation = ++this._ig;
    this._ns = options.mapStyle;
    this._nl = options.layers ? { ...options.layers } : null;
    const pluginContext = options.pluginContext ?? {
      enableGeocoder: false,
      enableZoneEdit: false,
      isAdmin: false
    };
    const requestedPlugins = options.clusterMarkers ? ["AMap.MarkerCluster"] : [];

    try {
      const amap = await ensureAMapLoaded({
        amapKey: options.amapKey,
        securityJsCode: options.securityJsCode,
        serviceHost: options.serviceHost,
        plugins: requestedPlugins,
        pluginContext
      });

      if (generation !== this._ig) {
        return false;
      }

      const resolvedStyle = this._ns ?? options.mapStyle;
      const resolvedLayers = this._nl ?? options.layers;

      this._dI(false);
      this._am = amap;
      this._lh = options.lightHost;
      this._cs = resolvedStyle;
      this._ns = resolvedStyle;
      this._vm = options.viewMode;

      // Keep zoomEnable true because AMap 2.0 blocks programmatic zoom when false.
      const map = new amap.Map(options.lightHost, {
        viewMode: options.viewMode,
        zoom: options.zoom,
        center: options.center ?? DEFAULT_CENTER,
        mapStyle: resolvedStyle,
        zoomEnable: true,
        dragEnable: true,
        showMapGrid: false,
        zooms: [3, 20],
        pitch: options.viewMode === "3D" ? 45 : 0,
        showBuildingBlock: options.viewMode === "3D"
      });
      this._mp = map;

      const handleComplete = () => {
        this._cb.recordSuccess();
        this._ck.onCircuitStateChange?.(this._cb.getSnapshot());
        this._ck.onMapReady?.();
      };

      const handleZoomEnd = () => {
        if (this._mp) {
          this._ck.onZoomChange?.(this._mp.getZoom());
        }
      };

      const handleError = (event?: unknown) => {
        const failure = toFailureInfo(event);
        this._cb.recordFailure(failure);
        this._ck.onCircuitStateChange?.(this._cb.getSnapshot());
      };

      const handlePan = () => {
        this._ck.onUserPan?.();
        this._ck.onUserMapInteraction?.();
      };
      const handleWheel = () => {
        this._ck.onUserZoom?.();
        this._ck.onUserMapInteraction?.();
      };
      const handlePointerDown = () => {
        this._ck.onUserMapInteraction?.();
      };
      const handleTouchStart = (ev: Event) => {
        if ((ev as TouchEvent).touches?.length >= 2) {
          this._ck.onUserZoom?.();
        }
        this._ck.onUserMapInteraction?.();
      };

      map.on("complete", handleComplete);
      map.on("zoomend", handleZoomEnd);
      map.on("error", handleError);
      map.on("dragstart", handlePan);

      options.lightHost.addEventListener("wheel", handleWheel, { passive: true });
      options.lightHost.addEventListener("pointerdown", handlePointerDown, { passive: true });
      options.lightHost.addEventListener("touchstart", handleTouchStart, { passive: true });

      const unbindContextLoss = attachWebGLContextLossHandlers({
        lightHost: options.lightHost,
        onContextLost: () => {
          this._ck.onContextLost?.();
        }
      });

      this._ch = [
        () => {
          map.off("complete", handleComplete);
          map.off("zoomend", handleZoomEnd);
          map.off("error", handleError);
          map.off("dragstart", handlePan);
          options.lightHost.removeEventListener("wheel", handleWheel);
          options.lightHost.removeEventListener("pointerdown", handlePointerDown);
          options.lightHost.removeEventListener("touchstart", handleTouchStart);
        },
        unbindContextLoss
      ];

      if (resolvedLayers) {
        this.setLayers(resolvedLayers);
      }

      this._ck.onCircuitStateChange?.(this._cb.getSnapshot());
      return true;
    } catch (error) {
      if (generation !== this._ig) {
        return false;
      }
      this._dI(false);
      this._cb.recordFailure(toFailureInfo(error));
      this._ck.onCircuitStateChange?.(this._cb.getSnapshot());
      this._ck.onMapError?.(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  setMapStyle(mapStyle: string): void {
    if (!mapStyle) {
      return;
    }
    this._ns = mapStyle;
    if (!this._mp || this._cs === mapStyle) {
      return;
    }
    this._mp.setMapStyle(mapStyle);
    this._cs = mapStyle;
  }

  setTheme(isDark: boolean, darkStyle: string, lightStyle: string): void {
    this.setMapStyle(isDark ? darkStyle : lightStyle);
  }

  setLayers(layers: LayerVisibility): void {
    this._nl = { ...layers };
    if (!this._mp || !this._am) {
      this._al = { ...layers };
      return;
    }

    const syncLayer = (
      enabled: boolean,
      currentEnabled: boolean,
      existing: AMapTileLayer | null,
      createLayer: () => AMapTileLayer
    ): AMapTileLayer | null => {
      if (enabled) {
        const layer = existing ?? createLayer();
        if (!currentEnabled || !existing) {
          this._mp?.add(layer);
        }
        layer.show();
        return layer;
      }
      if (existing && currentEnabled) {
        existing.hide();
        this._mp?.remove(existing);
      }
      return existing;
    };

    const TileLayer = this._am.TileLayer;
    if (!TileLayer) {
      this._al = { ...layers };
      return;
    }

    this._sl = syncLayer(
      layers.satellite,
      this._al.satellite,
      this._sl,
      () => new TileLayer.Satellite()
    );
    this._rl = syncLayer(
      layers.road_net,
      this._al.road_net,
      this._rl,
      () => new TileLayer.RoadNet()
    );
    this._tr = syncLayer(
      layers.traffic,
      this._al.traffic,
      this._tr,
      () => new TileLayer.Traffic({ autoRefresh: true, interval: 180 })
    );

    this._al = { ...layers };
  }

  async ensureClusterPluginReady(pluginContext: PluginAllowlistContext): Promise<boolean> {
    if (!this._am) {
      return false;
    }
    if (typeof this._am.MarkerCluster === "function") {
      return true;
    }
    try {
      await loadAllowedPlugins(this._am, ["AMap.MarkerCluster"], pluginContext);
      return typeof this._am.MarkerCluster === "function";
    } catch {
      return false;
    }
  }

  getViewMode(): ViewMode {
    return this._vm;
  }

  resize(): void {
    this._mp?.resize();
  }

  zoomIn(): void {
    this._mp?.zoomIn();
  }

  zoomOut(): void {
    this._mp?.zoomOut();
  }

  getMapCenter(): [number, number] {
    if (this._mp) {
      const center = this._mp.getCenter();
      const lng = center?.getLng?.();
      const lat = center?.getLat?.();
      if (Number.isFinite(lng) && Number.isFinite(lat)) {
        return [lng, lat];
      }
    }
    return [DEFAULT_CENTER[0], DEFAULT_CENTER[1]];
  }

  private _bDM(icon: string, zoneColor: string, isHome: boolean): HTMLElement {
    const root = document.createElement("div");
    root.className = "ha-amap-marker ha-amap-marker-zone ha-amap-marker-zone-draft";
    root.style.cssText = `width:32px;height:32px;border-radius:10px;${FLEX_CTR}pointer-events:none;background:${zoneColor};border:1.5px solid rgba(255,255,255,0.94);box-shadow:0 0 0 4px ${zoneColor}42,0 4px 14px rgba(0,0,0,0.45)`;
    const fallback = isHome ? "home" : "pin";
    const iconPath = resolveEntityIconPath(icon || undefined, fallback);
    root.appendChild(createSvgElement(iconPath, 18, "#ffffff"));
    return root;
  }

  private _uDP(radius: number, isDark: boolean, zoneColor?: string): void {
    if (this._drh && zoneColor) {
      this._drh.style.borderColor = zoneColor;
    }
    if (this._drp) {
      this._drp.textContent = `${Math.max(1, Math.round(radius))} m`;
      this._drp.style.background = isDark ? "rgba(15,23,42,0.9)" : "rgba(255,255,255,0.95)";
      this._drp.style.color = isDark ? "#f8fafc" : "#0f172a";
      this._drp.style.border = isDark
        ? "1px solid rgba(255,255,255,0.16)"
        : "1px solid rgba(15,23,42,0.14)";
      this._drp.style.boxShadow = isDark
        ? "0 4px 12px rgba(0,0,0,0.38)"
        : "0 4px 12px rgba(15,23,42,0.16)";
    }
  }

  // Hide the legacy radius box created by AMap CircleEditor.
  private _hCL(): void {
    const markers = this._lh?.querySelectorAll(".amap-marker");
    if (!markers) {
      return;
    }
    for (const node of markers) {
      if (!(node instanceof HTMLElement)) {
        continue;
      }
      if (
        node.matches(".ha-amap-marker, [data-circle-handle]") ||
        node.querySelector(".ha-amap-marker, [data-circle-handle]")
      ) {
        continue;
      }
      const text = node.textContent?.trim() ?? "";
      if (/^半径\s*[：:]/.test(text)) {
        node.style.display = "none";
      }
    }
  }

  clearZoneDraft(): void {
    this._dg += 1;
    const cleanupList = this._de;
    this._de = [];
    cleanupList.forEach(tryDo);
    if (this._ce) {
      tryDo(() => this._ce!.close());
      this._ce = null;
    }
    if (this._mp && this._dh) {
      tryDo(() => this._mp!.off("click", this._dh!));
    }
    this._dh = null;
    if (this._mp) {
      const toRemove = [this._dc, this._dm].filter(
        (item): item is AMapCircle | AMapMarker => item !== null
      );
      if (toRemove.length > 0) {
        tryDo(() => this._mp!.remove(toRemove));
      }
    }
    this._dc = null;
    this._dm = null;
    this._drh = null;
    this._drp = null;
    this._ddk = true;
    this._dk = null;
  }

  async syncZoneDraft(
    draft: ZoneDraftRenderParams | null,
    pluginContext: PluginAllowlistContext
  ): Promise<void> {
    if (!draft || !this._mp || !this._am || !pluginContext.enableZoneEdit || !pluginContext.isAdmin) {
      this.clearZoneDraft();
      return;
    }

    const isDark = draft.isDark ?? true;
    const editStyle = {
      strokeColor: draft.zoneColor,
      fillColor: draft.zoneColor,
      fillOpacity: isDark ? 0.14 : 0.12,
      strokeWeight: 2,
      strokeOpacity: 0.9,
      strokeStyle: "dashed" as const,
    };

    const gen = ++this._dg;
    if (this._dk === draft.sessionKey && this._dc && this._dm) {
      const currentCenter = this._dc.getCenter();
      if (
        Math.abs(currentCenter.getLng() - draft.gcjLng) > 1e-7
        || Math.abs(currentCenter.getLat() - draft.gcjLat) > 1e-7
      ) {
        this._dc.setCenter([draft.gcjLng, draft.gcjLat]);
        this._dm.setPosition([draft.gcjLng, draft.gcjLat]);
      }
      if (Math.abs(this._dc.getRadius() - draft.radius) >= 0.5) {
        this._dc.setRadius(draft.radius);
      }
      this._dc.setOptions(editStyle);
      this._dm.setContent(
        this._bDM(draft.icon, draft.zoneColor, draft.isHome)
      );
      this._ddk = isDark;
      this._uDP(draft.radius, isDark, draft.zoneColor);
      return;
    }

    const amap = this._am;
    const map = this._mp;
    if (typeof amap.CircleEditor !== "function") {
      try {
        await loadAllowedPlugins(amap, ["AMap.CircleEditor"], pluginContext);
      } catch {
        return;
      }
    }
    if (gen !== this._dg || !this._mp || !this._am || this._mp !== map) {
      return;
    }

    // Clear any previous draft session and preserve this async generation.
    this.clearZoneDraft();
    this._dg = gen;
    this._dk = draft.sessionKey;

    const circle = this._cC([draft.gcjLng, draft.gcjLat], draft.radius, {
      ...editStyle,
      zIndex: 160,
      extData: "zone:draft",
    });
    const marker = new amap.Marker({
      position: [draft.gcjLng, draft.gcjLat],
      content: this._bDM(draft.icon, draft.zoneColor, draft.isHome),
      anchor: "center",
      zIndex: 165,
      extData: "zone:draft-center",
      clickable: false,
    });
    map.add([circle, marker]);
    this._dc = circle;
    this._dm = marker;

    const centerHandleEl = document.createElement("div");
    centerHandleEl.setAttribute("data-circle-handle", "center");
    centerHandleEl.style.cssText =
      "width:34px;height:34px;border-radius:11px;background:transparent;cursor:grab;";

    const resizeHandleEl = document.createElement("div");
    resizeHandleEl.setAttribute("data-circle-handle", "radius");
    resizeHandleEl.style.cssText =
      `width:16px;height:16px;border-radius:50%;background:#ffffff;border:3px solid ${draft.zoneColor};box-shadow:0 2px 8px rgba(0,0,0,0.42);box-sizing:border-box;cursor:ew-resize;position:relative;`;
    const radiusPill = document.createElement("span");
    radiusPill.setAttribute("data-zone-radius-pill", "");
    radiusPill.style.cssText =
      "position:absolute;left:22px;top:50%;transform:translateY(-50%);pointer-events:none;white-space:nowrap;padding:3px 9px;border-radius:999px;font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.35;";
    resizeHandleEl.appendChild(radiusPill);
    this._drh = resizeHandleEl;
    this._drp = radiusPill;
    this._ddk = isDark;
    this._uDP(draft.radius, isDark, draft.zoneColor);

    const emitGeometry = () => {
      if (!this._dc) {
        return;
      }
      const center = this._dc.getCenter();
      const lng = center.getLng();
      const lat = center.getLat();
      const radius = this._dc.getRadius();
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(radius)) {
        return;
      }
      const roundedRadius = Math.max(1, Math.round(radius));
      this._dm?.setPosition([lng, lat]);
      this._uDP(roundedRadius, this._ddk);
      this._hCL();
      this._ck.onZoneDraftGeometryChange?.({
        gcjLng: lng,
        gcjLat: lat,
        radius: roundedRadius,
      });
    };

    const onMapClick = (event?: unknown) => {
      const lnglat = (event as { lnglat?: unknown } | undefined)?.lnglat;
      let lng = Number.NaN;
      let lat = Number.NaN;
      if (Array.isArray(lnglat) && lnglat.length >= 2) {
        lng = Number(lnglat[0]);
        lat = Number(lnglat[1]);
      } else if (lnglat && typeof lnglat === "object") {
        const obj = lnglat as { getLng?: () => number; getLat?: () => number; lng?: number; lat?: number };
        lng = typeof obj.getLng === "function" ? obj.getLng() : Number(obj.lng);
        lat = typeof obj.getLat === "function" ? obj.getLat() : Number(obj.lat);
      }
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || !this._dc) {
        return;
      }
      this._dc.setCenter([lng, lat]);
      this._dm?.setPosition([lng, lat]);
      emitGeometry();
    };
    this._dh = onMapClick;
    map.on("click", onMapClick);

    if (typeof amap.CircleEditor === "function") {
      const editor = new amap.CircleEditor(map, circle, {
        editOptions: editStyle,
        movePoint: { content: centerHandleEl, anchor: "center" },
        resizePoint: { content: resizeHandleEl, anchor: "center" },
      });
      const handleMoveOrAdjust = () => emitGeometry();
      editor.on("move", handleMoveOrAdjust);
      editor.on("adjust", handleMoveOrAdjust);
      editor.on("end", handleMoveOrAdjust);
      this._de = [
        () => {
          editor.off("move", handleMoveOrAdjust);
          editor.off("adjust", handleMoveOrAdjust);
          editor.off("end", handleMoveOrAdjust);
        },
      ];
      this._ce = editor;
      editor.open();
      this._hCL();
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (gen === this._dg) {
            this._hCL();
          }
        });
      }
    }
  }

  private _cO(): void {
    tryDo(() => this._cl?.setMap(null));
    this._cl = null;
    this._cp = [];

    if (this._mp && this._ov.length > 0) {
      tryDo(() => this._mp!.remove(this._ov));
    }
    this._ov = [];
    this._ef = [];
    this._zf = [];
  }

  private _cM(
    entity: ParsedMapEntity,
    content: HTMLElement,
    zIndex: number,
    offset?: AMapPixel
  ): AMapMarker {
    const amap = this._am!;
    const marker = new amap.Marker({
      position: [entity.gcjLng!, entity.gcjLat!],
      content,
      anchor: offset ? "bottom-center" : "center",
      offset,
      zIndex,
      extData: entity.entityId,
      title: entity.displayName,
      clickable: true
    });
    marker.on("click", () => {
      this._ck.onSelectEntity?.(entity.entityId);
    });
    return marker;
  }

  private _cC(
    center: [number, number],
    radius: number,
    options: {
      strokeColor: string;
      fillColor: string;
      fillOpacity: number;
      strokeWeight: number;
      strokeOpacity: number;
      strokeStyle?: "solid" | "dashed";
      zIndex?: number;
      extData?: unknown;
    }
  ): AMapCircle {
    const amap = this._am!;
    return new amap.Circle({
      center,
      radius,
      strokeColor: options.strokeColor,
      fillColor: options.fillColor,
      fillOpacity: options.fillOpacity,
      strokeWeight: options.strokeWeight,
      strokeOpacity: options.strokeOpacity,
      strokeStyle: options.strokeStyle ?? "solid",
      zIndex: options.zIndex ?? 10,
      extData: options.extData,
      bubble: true
    });
  }

  renderEntities(params: RenderEntitiesParams): void {
    if (!this._mp || !this._am) {
      return;
    }

    const { snapshot, activeTab, selectedEntityId, editingZoneEntityId, config, isDark } = params;
    const amap = this._am;
    const map = this._mp;

    this._cO();

    const selectedEntity = selectedEntityId ? snapshot.allById.get(selectedEntityId) ?? null : null;
    const nextOverlays: AMapOverlay[] = [];
    const entityFit: AMapOverlay[] = [];
    const zoneFit: AMapOverlay[] = [];
    const clusterTargets: ParsedMapEntity[] = [];

    // 1. Zone circles follow tab and selection rules.
    for (const zone of snapshot.zones) {
      if (!isLoc(zone) || (editingZoneEntityId && zone.entityId === editingZoneEntityId)) continue;
      const isSelectedZone = zone.entityId === selectedEntityId;
      const isHighlighted = isSelectedZone || Boolean(selectedEntity?.currentZoneId === zone.entityId);

      const shouldShowCircle =
        activeTab === "zones"
          ? !zone.passive || isSelectedZone
          : config.show_zone_radius || isHighlighted;

      if (shouldShowCircle) {
        const circle = this._cC([zone.gcjLng!, zone.gcjLat!], zone.radius, {
          strokeColor: zone.zoneColor,
          fillColor: zone.zoneColor,
          fillOpacity: isHighlighted ? (isDark ? 0.16 : 0.14) : (isDark ? 0.09 : 0.10),
          strokeWeight: isHighlighted ? 2 : 1.5,
          strokeOpacity: isHighlighted ? 0.88 : (isDark ? 0.56 : 0.50),
          zIndex: isHighlighted ? 25 : 10,
          extData: zone.entityId
        });
        nextOverlays.push(circle);
        zoneFit.push(circle);
      }
    }

    // 2. Selected entity GPS accuracy circle.
    if (
      isLoc(selectedEntity)
      && selectedEntity.domain !== "zone"
      && selectedEntity.gpsAccuracy !== null
      && selectedEntity.gpsAccuracy > 0
    ) {
      nextOverlays.push(this._cC(
        [selectedEntity.gcjLng!, selectedEntity.gcjLat!],
        selectedEntity.gpsAccuracy,
        {
          strokeColor: "#38bdf8",
          fillColor: "#38bdf8",
          fillOpacity: 0.12,
          strokeWeight: 1.5,
          strokeOpacity: 0.75,
          strokeStyle: "dashed",
          zIndex: 20,
          extData: `${selectedEntity.entityId}:accuracy`
        }
      ));
    }

    // 3. Zone center badge markers (visible across tabs).
    for (const zone of snapshot.zones) {
      if (!isLoc(zone) || (editingZoneEntityId && zone.entityId === editingZoneEntityId)) continue;
      const isSelected = zone.entityId === selectedEntityId;
      const zoneMarker = this._cM(
        zone,
        buildZoneMarkerContent(zone, isSelected, isDark),
        isSelected ? 120 : 80
      );
      nextOverlays.push(zoneMarker);
      zoneFit.push(zoneMarker);

      // Stack occupants above the zone badge on the people tab.
      if (activeTab === "people" && zone.occupants.length > 0) {
        const locatedOccupants = zone.occupants.filter((person) => person.hasLocation);
        if (locatedOccupants.length > 0) {
          const stackContent = buildZoneOccupantsStackContent(
            locatedOccupants,
            selectedEntityId,
            isDark,
            this._ck.onSelectEntity
          );
          const stackMarker = new amap.Marker({
            position: [zone.gcjLng!, zone.gcjLat!],
            content: stackContent,
            anchor: "bottom-center",
            offset: createMarkerPixel(amap, 0, -22),
            zIndex: 130,
            extData: `${zone.entityId}:occupants`,
            clickable: true
          });
          stackMarker.on("click", () => {
            const first = locatedOccupants[0];
            if (first) {
              this._ck.onSelectEntity?.(first.entityId);
            }
          });
          nextOverlays.push(stackMarker);
          entityFit.push(stackMarker);
        }
      }
    }

    // 4. Markers for people and devices by active tab.
    const canCluster = Boolean(config.cluster_markers && typeof amap.MarkerCluster === "function");

    const addEl = (e: ParsedMapEntity, c: HTMLElement, z = 140) => {
      const m = this._cM(e, c, z);
      nextOverlays.push(m);
      entityFit.push(m);
    };
    if (activeTab === "people") {
      for (const person of snapshot.people) {
        if (!person.hasLocation || person.currentZoneId !== null) continue;
        if (canCluster) clusterTargets.push(person);
        else addEl(person, buildPersonAvatarContent(person, person.entityId === selectedEntityId, isDark), person.entityId === selectedEntityId ? 140 : 100);
      }
    } else if (activeTab === "devices") {
      for (const device of snapshot.devices) {
        if (!device.hasLocation) continue;
        if (canCluster) clusterTargets.push(device);
        else addEl(device, buildDeviceMarkerContent(device, device.entityId === selectedEntityId, isDark), device.entityId === selectedEntityId ? 140 : 100);
      }
      if (isLoc(selectedEntity) && selectedEntity.domain === "person") {
        addEl(selectedEntity, buildPersonAvatarContent(selectedEntity, true, isDark));
      }
    } else if (activeTab === "zones" && isLoc(selectedEntity) && selectedEntity.domain !== "zone") {
      addEl(selectedEntity, selectedEntity.domain === "person" ? buildPersonAvatarContent(selectedEntity, true, isDark) : buildDeviceMarkerContent(selectedEntity, true, isDark));
    }

    if (nextOverlays.length > 0) {
      map.add(nextOverlays);
    }
    this._ov = nextOverlays;
    this._ef = entityFit;
    this._zf = zoneFit;

    // 5. Feed un-zoned clustered points through AMap.MarkerCluster without duplicate markers.
    if (canCluster && clusterTargets.length > 0 && amap.MarkerCluster) {
      const entityMap = new Map(clusterTargets.map((item) => [item.entityId, item]));
      const clusterData: AMapMarkerClusterDataItem[] = clusterTargets.map((entity) => ({
        lnglat: [entity.gcjLng!, entity.gcjLat!],
        entityId: entity.entityId
      }));

      this._cp = clusterTargets.map((entity) => [entity.gcjLng!, entity.gcjLat!]);
      this._cl = new amap.MarkerCluster(map, clusterData, {
        gridSize: 60,
        maxZoom: 16,
        averageCenter: true,
        renderMarker: (context) => {
          const item = context.data[0];
          const entityId = typeof item?.entityId === "string" ? item.entityId : "";
          const entity = entityMap.get(entityId);
          if (!entity) {
            return;
          }
          const isSelected = entity.entityId === selectedEntityId;
          const content =
            entity.domain === "person"
              ? buildPersonAvatarContent(entity, isSelected, isDark)
              : buildDeviceMarkerContent(entity, isSelected, isDark);
          content.addEventListener("click", (event) => {
            event.stopPropagation();
            this._ck.onSelectEntity?.(entity.entityId);
          });
          context.marker.setContent(content);
          context.marker.setExtData?.(entity.entityId);
        },
        renderClusterMarker: (context) => {
          const bubble = buildClusterBubbleContent(context.count, isDark);
          bubble.addEventListener("click", (event) => {
            event.stopPropagation();
            const pos = context.marker.getPosition();
            const nextZoom = Math.min(FOCUS_MAX_ZOOM, map.getZoom() + 2);
            map.setZoomAndCenter(nextZoom, pos, false, 250);
          });
          context.marker.setContent(bubble);
        }
      });
    }
  }

  fitAll(params: FitAllParams): void {
    if (!this._mp) {
      return;
    }
    const avoid = computeFitViewAvoid({
      layoutMode: params.layoutMode,
      halfHeight: params.halfHeight,
      sidebarWidth: params.sidebarWidth,
      sidebarCollapsed: params.sidebarCollapsed
    });

    const makeClusterFitOverlays = (): AMapOverlay[] =>
      this._am ? this._cp.map((position) => new this._am!.Marker({ position })) : [];

    const targets: AMapOverlay[] = [];
    if (params.activeTab === "zones" || params.fitZones) {
      targets.push(...this._ef, ...makeClusterFitOverlays(), ...this._zf);
    } else if (this._ef.length > 0 || this._cp.length > 0) {
      targets.push(...this._ef, ...makeClusterFitOverlays());
    } else {
      targets.push(...this._zf);
    }

    if (targets.length === 0) {
      return;
    }

    this._mp.setFitView(targets, Boolean(params.immediately), avoid, FOCUS_MAX_ZOOM);
  }

  private _off(params: FocusEntityParams): ViewportOffsets {
    return (
      params.viewportOffsets
      ?? computeViewportOffsetsForLayout({
        layoutMode: params.layoutMode,
        sheetVisibleHeight: params.sheetVisibleHeight,
        halfHeight: params.halfHeight,
        sidebarWidth: params.sidebarWidth,
        sidebarCollapsed: params.sidebarCollapsed
      })
    );
  }

  focusEntity(entity: ParsedMapEntity, params: FocusEntityParams): boolean {
    if (!this._mp || !isLoc(entity)) return false;

    const targetZoom = clampFocusZoom(params.zoom ?? entity.focusZoom);
    const compensatedCenter = computeCompensatedCenter(
      this._mp,
      [entity.gcjLng!, entity.gcjLat!],
      targetZoom,
      this._off(params),
      this._am?.Pixel
    );

    this._mp.setZoomAndCenter(
      targetZoom,
      compensatedCenter,
      Boolean(params.immediately),
      params.durationMs ?? 350
    );
    return true;
  }

  startPlaybackFollow(
    points: Array<[number, number]>,
    initialSample: [number, number],
    params: FocusEntityParams,
    preserveZoom = false
  ): number {
    if (!this._mp) {
      return preserveZoom ? (params.zoom ?? 12) : computePlaybackCruiseZoom(points, params.zoom ?? 12);
    }
    const currentZoom = this._mp.getZoom();
    const cruiseZoom = preserveZoom && Number.isFinite(currentZoom)
      ? currentZoom
      : computePlaybackCruiseZoom(points, currentZoom);
    const compensated = computeCompensatedCenter(
      this._mp,
      initialSample,
      cruiseZoom,
      this._off(params),
      this._am?.Pixel
    );
    this._mp.setZoomAndCenter(cruiseZoom, compensated, false, 420);
    this._lp = Date.now();
    this._fc = [compensated.getLng(), compensated.getLat()];
    this._ft = 0;
    return cruiseZoom;
  }

  followPlaybackSample(
    point: [number, number],
    lookAhead: [number, number] | null,
    cruiseZoom: number,
    params: FocusEntityParams
  ): boolean {
    if (!this._mp) {
      return false;
    }
    const map = this._mp;
    const zoom = map.getZoom();
    const activeZoom = Number.isFinite(zoom) ? zoom : cruiseZoom;
    if (params.smooth) {
      const now = Date.now();
      if (now - this._lp < 430) {
        this._fc = null;
        this._ft = now;
        return false;
      }
      const offsets = this._off(params);
      const la = lookAhead ?? point;
      const wPt = activeZoom >= 15.2 ? 0.85 : 0.75;
      const target: [number, number] = [point[0] * wPt + la[0] * (1 - wPt), point[1] * wPt + la[1] * (1 - wPt)];
      const desired = computeCompensatedCenter(map, target, activeZoom, offsets, this._am?.Pixel);
      const dLng = desired.getLng();
      const dLat = desired.getLat();
      let cur = this._fc;
      if (!cur || this._ft === 0 || now - this._ft > 250) {
        const mc = map.getCenter();
        cur = [mc.getLng(), mc.getLat()];
      }
      const dt = Math.min(80, Math.max(4, this._ft ? now - this._ft : 16));
      this._ft = now;
      const a = 1 - Math.exp(-dt / 200);
      const next: [number, number] = [cur[0] + (dLng - cur[0]) * a, cur[1] + (dLat - cur[1]) * a];
      this._fc = next;
      map.setZoomAndCenter(activeZoom, next, true, 0);
      return true;
    }
    // Project relative to the current center so world and container pixels match.
    const ptPx = map.lngLatToPixel(point, activeZoom);
    const cPx = map.lngLatToPixel(map.getCenter(), activeZoom);
    const pxX = (p: AMapPixel) => (typeof p.getX === "function" ? p.getX() : p.x);
    const pxY = (p: AMapPixel) => (typeof p.getY === "function" ? p.getY() : p.y);
    const sz = map.getSize();
    const w = Math.max(1, typeof sz.getWidth === "function" ? sz.getWidth() : sz.width);
    const h = Math.max(1, typeof sz.getHeight === "function" ? sz.getHeight() : sz.height);
    const sx = w / 2 + (pxX(ptPx) - pxX(cPx));
    const sy = h / 2 + (pxY(ptPx) - pxY(cPx));

    const offsets = this._off(params);
    const l = Math.max(0, offsets.left ?? 0);
    const r = Math.max(0, offsets.right ?? 0);
    const t = Math.max(0, offsets.top ?? 0);
    const b = Math.max(0, offsets.bottom ?? 0);
    const close = activeZoom >= 15.2;
    const margin = close ? 0.32 : 0.24;
    const mx = Math.max(1, w - l - r) * margin;
    const my = Math.max(1, h - t - b) * margin;
    if (sx >= l + mx && sx <= w - r - mx && sy >= t + my && sy <= h - b - my) {
      return false;
    }

    const now = Date.now();
    if (now - this._lp < (close ? 260 : 360)) {
      return false;
    }
    const la = lookAhead ?? point;
    const wPt = close ? 0.8 : 0.65;
    const wLa = 1 - wPt;
    const target: [number, number] = [point[0] * wPt + la[0] * wLa, point[1] * wPt + la[1] * wLa];
    const compensated = computeCompensatedCenter(map, target, activeZoom, offsets, this._am?.Pixel);
    map.setZoomAndCenter(activeZoom, compensated, false, close ? 300 : 380);
    this._lp = now;
    return true;
  }

  private _dI(bumpGeneration: boolean): void {
    if (bumpGeneration) {
      this._ig += 1;
    }
    const cleanupList = this._ch;
    this._ch = [];

    if (this._mp) {
      const layerOverlays = [this._sl, this._rl, this._tr].filter(
        (layer): layer is AMapTileLayer => layer !== null
      );
      if (layerOverlays.length > 0) {
        tryDo(() => this._mp!.remove(layerOverlays));
      }
    }

    this._tl.clear(this._mp);
    this.clearZoneDraft();

    destroyAmapInstance({
      map: this._mp,
      lightHost: this._lh,
      overlays: this._ov,
      cluster: this._cl,
      circleEditor: this._ce,
      cleanupListeners: cleanupList
    });

    this._mp = null;
    this._am = null;
    this._lh = null;
    this._ov = [];
    this._ef = [];
    this._zf = [];
    this._cl = null;
    this._ce = null;
    this._cp = [];
    this._sl = null;
    this._rl = null;
    this._tr = null;
    this._al = { satellite: false, road_net: false, traffic: false };
    this._cs = null;
    this._ns = null;
    this._nl = null;
    this._lp = 0;
    this._fc = null;
    this._ft = 0;
  }

  destroy(): void {
    this._dI(true);
  }
}

export { ICON_PATHS };
