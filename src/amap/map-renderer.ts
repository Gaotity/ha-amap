import type { ParsedEntitiesSnapshot, ParsedMapEntity } from "../data/entities";
import type { PlaybackSample, TrackSegment } from "../data/history";
import {
  clampFocusZoom,
  computeCompensatedCenter,
  computeFitViewAvoid,
  computeViewportOffsetsForLayout,
  FOCUS_MAX_ZOOM,
  type CameraLayoutMode,
  type ViewportOffsets
} from "../geo/camera-math";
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
import { AmapTrackLayer, type PlaybackMarkerOptions } from "./track-layer";

const DEFAULT_CENTER: [number, number] = [116.397428, 39.90923];

export interface AmapRendererCallbacks {
  onSelectEntity?: (entityId: string) => void;
  onCircuitStateChange?: (snapshot: CircuitBreakerSnapshot) => void;
  onMapReady?: () => void;
  onMapError?: (error: Error) => void;
  onContextLost?: () => void;
  onZoomChange?: (zoom: number) => void;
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

export function buildPersonAvatarContent(
  entity: ParsedMapEntity,
  selected: boolean,
  isDark: boolean,
  size = 34,
  stacked = false
): HTMLElement {
  const root = document.createElement("div");
  root.className = "ha-amap-marker ha-amap-marker-person";
  root.setAttribute("data-entity-id", entity.entityId);
  root.title = entity.displayName;
  const border = selected
    ? "2px solid #38bdf8"
    : stacked
      ? `1.5px solid ${isDark ? "#181a20" : "#ffffff"}`
      : `1px solid ${isDark ? "rgba(255,255,255,0.22)" : "rgba(15,23,42,0.14)"}`;
  const boxShadow = isDark
    ? "0 2px 8px rgba(0,0,0,0.42)"
    : "0 2px 8px rgba(15,23,42,0.18)";
  root.style.cssText = [
    `width:${size}px`,
    `height:${size}px`,
    "border-radius:10px",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "overflow:hidden",
    "cursor:pointer",
    "box-sizing:border-box",
    "font-size:13px",
    "font-weight:600",
    "user-select:none",
    `background:${isDark ? "#1f2430" : "#ffffff"}`,
    `color:${isDark ? "#f3f4f6" : "#111827"}`,
    `border:${border}`,
    `box-shadow:${boxShadow}`
  ].join(";");

  if (entity.entityPicture) {
    const img = document.createElement("img");
    img.src = entity.entityPicture;
    img.alt = entity.displayName;
    img.style.cssText = "width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;";
    root.appendChild(img);
  } else {
    const initial = entity.displayName.slice(0, 1) || "人";
    root.textContent = initial;
  }

  return root;
}

export function buildDeviceMarkerContent(
  entity: ParsedMapEntity,
  selected: boolean,
  isDark: boolean
): HTMLElement {
  const root = document.createElement("div");
  root.className = "ha-amap-marker ha-amap-marker-device";
  root.setAttribute("data-entity-id", entity.entityId);
  root.title = entity.displayName;
  const border = selected
    ? "2px solid #38bdf8"
    : `1px solid ${isDark ? "rgba(255,255,255,0.2)" : "rgba(15,23,42,0.14)"}`;
  const boxShadow = isDark
    ? "0 2px 8px rgba(0,0,0,0.42)"
    : "0 2px 8px rgba(15,23,42,0.18)";
  root.style.cssText = [
    "width:32px",
    "height:32px",
    "border-radius:10px",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "cursor:pointer",
    "box-sizing:border-box",
    `background:${isDark ? "#1e293b" : "#ffffff"}`,
    `border:${border}`,
    `box-shadow:${boxShadow}`
  ].join(";");

  const iconPath = resolveEntityIconPath(entity.icon ?? undefined, "radar");
  root.appendChild(createSvgElement(iconPath, 18, isDark ? "#38bdf8" : "#0284c7"));
  return root;
}

export function buildZoneMarkerContent(entity: ParsedMapEntity, selected: boolean): HTMLElement {
  const root = document.createElement("div");
  root.className = "ha-amap-marker ha-amap-marker-zone";
  root.setAttribute("data-entity-id", entity.entityId);
  root.title = entity.displayName;
  root.style.cssText = [
    "width:32px",
    "height:32px",
    "border-radius:10px",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "cursor:pointer",
    "box-sizing:border-box",
    `background:${entity.zoneColor}`,
    `border:${selected ? "2px solid #ffffff" : "none"}`,
    "box-shadow:0 2px 8px rgba(0,0,0,0.28)"
  ].join(";");

  const fallback = entity.entityId === "zone.home" ? "home" : "pin";
  const iconPath = resolveEntityIconPath(entity.icon ?? undefined, fallback);
  root.appendChild(createSvgElement(iconPath, 18, "#ffffff"));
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
  container.style.cssText = [
    "display:inline-flex",
    "align-items:center"
  ].join(";");

  const visible = occupants.slice(0, 3);
  visible.forEach((person, index) => {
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
    extra.style.cssText = [
      "margin-left:-4px",
      "padding:0 6px",
      "height:24px",
      "border-radius:8px",
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "box-sizing:border-box",
      "font-size:11px",
      "font-weight:700",
      `background:${isDark ? "#1f2430" : "#ffffff"}`,
      `border:1.5px solid ${isDark ? "#181a20" : "#ffffff"}`,
      `box-shadow:${isDark ? "0 2px 8px rgba(0,0,0,0.42)" : "0 2px 8px rgba(15,23,42,0.18)"}`,
      `color:${isDark ? "#e5e7eb" : "#1f2937"}`
    ].join(";");
    container.appendChild(extra);
  }

  return container;
}

export function buildClusterBubbleContent(count: number, isDark: boolean): HTMLElement {
  const bubble = document.createElement("div");
  bubble.className = "ha-amap-cluster-bubble";
  bubble.textContent = String(count);
  bubble.style.cssText = [
    "min-width:34px",
    "height:34px",
    "padding:0 8px",
    "border-radius:17px",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "font-size:13px",
    "font-weight:700",
    "cursor:pointer",
    `background:${isDark ? "#38bdf8" : "#0284c7"}`,
    "color:#ffffff",
    "border:1.5px solid rgba(255,255,255,0.85)",
    "box-shadow:0 2px 8px rgba(0,0,0,0.32)"
  ].join(";");
  return bubble;
}

/**
 * Manages the AMap JS API 2.0 map instance, layers, markers, circles, and camera actions.
 */
export class AmapMapRenderer {
  private readonly circuitBreaker: MapInitCircuitBreaker;
  private readonly callbacks: AmapRendererCallbacks;
  private readonly trackLayer = new AmapTrackLayer();

  private amap: AMapNamespace | null = null;
  private map: AMapMap | null = null;
  private lightHost: HTMLElement | null = null;

  private overlays: AMapOverlay[] = [];
  private entityFitOverlays: AMapOverlay[] = [];
  private zoneFitOverlays: AMapOverlay[] = [];
  private cluster: AMapMarkerCluster | null = null;
  private circleEditor: AMapCircleEditor | null = null;
  private clusterFitPoints: Array<[number, number]> = [];
  private draftSessionKey: string | null = null;
  private draftCircle: AMapCircle | null = null;
  private draftMarker: AMapMarker | null = null;
  private draftMapClickHandler: ((event?: unknown) => void) | null = null;
  private draftEditorCleanup: Array<() => void> = [];
  private draftSyncGeneration = 0;

  private satelliteLayer: AMapTileLayer | null = null;
  private roadNetLayer: AMapTileLayer | null = null;
  private trafficLayer: AMapTileLayer | null = null;
  private activeLayers: LayerVisibility = {
    satellite: false,
    road_net: false,
    traffic: false
  };

  private currentStyle: string | null = null;
  private desiredStyle: string | null = null;
  private desiredLayers: LayerVisibility | null = null;
  private currentViewMode: ViewMode = "2D";
  private cleanupHandles: Array<() => void> = [];
  private initGeneration = 0;

  constructor(
    callbacks: AmapRendererCallbacks = {},
    circuitBreaker: MapInitCircuitBreaker = mapInitCircuitBreaker
  ) {
    this.callbacks = callbacks;
    this.circuitBreaker = circuitBreaker;
  }

  getMap(): AMapMap | null {
    return this.map;
  }

  getAmapNamespace(): AMapNamespace | null {
    return this.amap;
  }

  isInitialized(): boolean {
    return this.map !== null;
  }

  setTrack(segments: TrackSegment[]): void {
    this.trackLayer.setTrack(this.amap, this.map, segments);
  }

  setPlaybackPoint(sample: PlaybackSample | null, options?: PlaybackMarkerOptions): void {
    this.trackLayer.setPlaybackSample(this.amap, this.map, sample, options);
  }

  clearTrack(): void {
    this.trackLayer.clear(this.map);
    this.clearZoneDraft();
  }

  async init(options: AmapRendererInitOptions): Promise<boolean> {
    const trigger = options.trigger ?? "mount";
    if (!this.circuitBreaker.canAttemptInit(trigger)) {
      this.callbacks.onCircuitStateChange?.(this.circuitBreaker.getSnapshot());
      return false;
    }

    if (!this.circuitBreaker.recordAttempt(trigger)) {
      this.callbacks.onCircuitStateChange?.(this.circuitBreaker.getSnapshot());
      return false;
    }

    const generation = ++this.initGeneration;
    this.desiredStyle = options.mapStyle;
    this.desiredLayers = options.layers ? { ...options.layers } : null;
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

      if (generation !== this.initGeneration) {
        return false;
      }

      const resolvedStyle = this.desiredStyle ?? options.mapStyle;
      const resolvedLayers = this.desiredLayers ?? options.layers;

      this.destroyInternal(false);
      this.amap = amap;
      this.lightHost = options.lightHost;
      this.currentStyle = resolvedStyle;
      this.desiredStyle = resolvedStyle;
      this.currentViewMode = options.viewMode;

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
      this.map = map;

      const handleComplete = () => {
        this.circuitBreaker.recordSuccess();
        this.callbacks.onCircuitStateChange?.(this.circuitBreaker.getSnapshot());
        this.callbacks.onMapReady?.();
      };

      const handleZoomEnd = () => {
        if (this.map) {
          this.callbacks.onZoomChange?.(this.map.getZoom());
        }
      };

      const handleError = (event?: unknown) => {
        const failure = toFailureInfo(event);
        this.circuitBreaker.recordFailure(failure);
        this.callbacks.onCircuitStateChange?.(this.circuitBreaker.getSnapshot());
      };

      map.on("complete", handleComplete);
      map.on("zoomend", handleZoomEnd);
      map.on("error", handleError);

      const unbindContextLoss = attachWebGLContextLossHandlers({
        lightHost: options.lightHost,
        onContextLost: () => {
          this.callbacks.onContextLost?.();
        }
      });

      this.cleanupHandles = [
        () => {
          map.off("complete", handleComplete);
          map.off("zoomend", handleZoomEnd);
          map.off("error", handleError);
        },
        unbindContextLoss
      ];

      if (resolvedLayers) {
        this.setLayers(resolvedLayers);
      }

      this.callbacks.onCircuitStateChange?.(this.circuitBreaker.getSnapshot());
      return true;
    } catch (error) {
      if (generation !== this.initGeneration) {
        return false;
      }
      this.destroyInternal(false);
      this.circuitBreaker.recordFailure(toFailureInfo(error));
      this.callbacks.onCircuitStateChange?.(this.circuitBreaker.getSnapshot());
      this.callbacks.onMapError?.(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  setMapStyle(mapStyle: string): void {
    if (!mapStyle) {
      return;
    }
    this.desiredStyle = mapStyle;
    if (!this.map || this.currentStyle === mapStyle) {
      return;
    }
    this.map.setMapStyle(mapStyle);
    this.currentStyle = mapStyle;
  }

  setTheme(isDark: boolean, darkStyle: string, lightStyle: string): void {
    this.setMapStyle(isDark ? darkStyle : lightStyle);
  }

  setLayers(layers: LayerVisibility): void {
    this.desiredLayers = { ...layers };
    if (!this.map || !this.amap) {
      this.activeLayers = { ...layers };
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
          this.map?.add(layer);
        }
        layer.show();
        return layer;
      }
      if (existing && currentEnabled) {
        existing.hide();
        this.map?.remove(existing);
      }
      return existing;
    };

    const TileLayer = this.amap.TileLayer;
    if (!TileLayer) {
      this.activeLayers = { ...layers };
      return;
    }

    this.satelliteLayer = syncLayer(
      layers.satellite,
      this.activeLayers.satellite,
      this.satelliteLayer,
      () => new TileLayer.Satellite()
    );
    this.roadNetLayer = syncLayer(
      layers.road_net,
      this.activeLayers.road_net,
      this.roadNetLayer,
      () => new TileLayer.RoadNet()
    );
    this.trafficLayer = syncLayer(
      layers.traffic,
      this.activeLayers.traffic,
      this.trafficLayer,
      () => new TileLayer.Traffic({ autoRefresh: true, interval: 180 })
    );

    this.activeLayers = { ...layers };
  }

  async ensureClusterPluginReady(pluginContext: PluginAllowlistContext): Promise<boolean> {
    if (!this.amap) {
      return false;
    }
    if (typeof this.amap.MarkerCluster === "function") {
      return true;
    }
    try {
      await loadAllowedPlugins(this.amap, ["AMap.MarkerCluster"], pluginContext);
      return typeof this.amap.MarkerCluster === "function";
    } catch {
      return false;
    }
  }

  getViewMode(): ViewMode {
    return this.currentViewMode;
  }

  resize(): void {
    this.map?.resize();
  }

  zoomIn(): void {
    this.map?.zoomIn();
  }

  zoomOut(): void {
    this.map?.zoomOut();
  }

  getMapCenter(): [number, number] {
    if (this.map) {
      const center = this.map.getCenter();
      const lng = center?.getLng?.();
      const lat = center?.getLat?.();
      if (Number.isFinite(lng) && Number.isFinite(lat)) {
        return [lng, lat];
      }
    }
    return [DEFAULT_CENTER[0], DEFAULT_CENTER[1]];
  }

  private buildDraftMarkerContent(icon: string, zoneColor: string, isHome: boolean): HTMLElement {
    const root = document.createElement("div");
    root.className = "ha-amap-marker ha-amap-marker-zone ha-amap-marker-zone-draft";
    root.style.cssText = [
      "width:32px",
      "height:32px",
      "border-radius:10px",
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "box-sizing:border-box",
      "pointer-events:none",
      `background:${zoneColor}`,
      "border:2px solid #ffffff",
      "box-shadow:0 2px 10px rgba(0,0,0,0.36)"
    ].join(";");
    const fallback = isHome ? "home" : "pin";
    const iconPath = resolveEntityIconPath(icon || undefined, fallback);
    root.appendChild(createSvgElement(iconPath, 18, "#ffffff"));
    return root;
  }

  clearZoneDraft(): void {
    this.draftSyncGeneration += 1;
    const cleanupList = this.draftEditorCleanup;
    this.draftEditorCleanup = [];
    for (const fn of cleanupList) {
      try {
        fn();
      } catch {
        // Ignore event cleanup errors while closing draft editor.
      }
    }
    if (this.circleEditor) {
      try {
        this.circleEditor.close();
      } catch {
        // Ignore close errors if editor is already inactive.
      }
      this.circleEditor = null;
    }
    if (this.map && this.draftMapClickHandler) {
      try {
        this.map.off("click", this.draftMapClickHandler);
      } catch {
        // Ignore click listener removal errors.
      }
    }
    this.draftMapClickHandler = null;
    if (this.map) {
      const toRemove = [this.draftCircle, this.draftMarker].filter(
        (item): item is AMapCircle | AMapMarker => item !== null
      );
      if (toRemove.length > 0) {
        try {
          this.map.remove(toRemove);
        } catch {
          // Ignore draft overlay removal errors when map is inactive.
        }
      }
    }
    this.draftCircle = null;
    this.draftMarker = null;
    this.draftSessionKey = null;
  }

  async syncZoneDraft(
    draft: ZoneDraftRenderParams | null,
    pluginContext: PluginAllowlistContext
  ): Promise<void> {
    if (!draft || !this.map || !this.amap || !pluginContext.enableZoneEdit || !pluginContext.isAdmin) {
      this.clearZoneDraft();
      return;
    }

    const gen = ++this.draftSyncGeneration;
    if (this.draftSessionKey === draft.sessionKey && this.draftCircle && this.draftMarker) {
      const currentCenter = this.draftCircle.getCenter();
      if (
        Math.abs(currentCenter.getLng() - draft.gcjLng) > 1e-7
        || Math.abs(currentCenter.getLat() - draft.gcjLat) > 1e-7
      ) {
        this.draftCircle.setCenter([draft.gcjLng, draft.gcjLat]);
        this.draftMarker.setPosition([draft.gcjLng, draft.gcjLat]);
      }
      if (Math.abs(this.draftCircle.getRadius() - draft.radius) >= 0.5) {
        this.draftCircle.setRadius(draft.radius);
      }
      this.draftCircle.setOptions({
        strokeColor: draft.zoneColor,
        fillColor: draft.zoneColor,
      });
      this.draftMarker.setContent(
        this.buildDraftMarkerContent(draft.icon, draft.zoneColor, draft.isHome)
      );
      return;
    }

    const amap = this.amap;
    const map = this.map;
    if (typeof amap.CircleEditor !== "function") {
      try {
        await loadAllowedPlugins(amap, ["AMap.CircleEditor"], pluginContext);
      } catch {
        return;
      }
    }
    if (gen !== this.draftSyncGeneration || !this.map || !this.amap || this.map !== map) {
      return;
    }

    // Clear any previous draft session and preserve this async generation.
    this.clearZoneDraft();
    this.draftSyncGeneration = gen;
    this.draftSessionKey = draft.sessionKey;

    const circle = this.createCircleOverlay([draft.gcjLng, draft.gcjLat], draft.radius, {
      strokeColor: draft.zoneColor,
      fillColor: draft.zoneColor,
      fillOpacity: 0.24,
      strokeWeight: 2.5,
      strokeOpacity: 0.95,
      strokeStyle: "dashed",
      zIndex: 160,
      extData: "zone:draft",
    });
    const marker = new amap.Marker({
      position: [draft.gcjLng, draft.gcjLat],
      content: this.buildDraftMarkerContent(draft.icon, draft.zoneColor, draft.isHome),
      anchor: "center",
      zIndex: 165,
      extData: "zone:draft-center",
      clickable: false,
    });
    map.add([circle, marker]);
    this.draftCircle = circle;
    this.draftMarker = marker;

    const emitGeometry = () => {
      if (!this.draftCircle) {
        return;
      }
      const center = this.draftCircle.getCenter();
      const lng = center.getLng();
      const lat = center.getLat();
      const radius = this.draftCircle.getRadius();
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(radius)) {
        return;
      }
      this.draftMarker?.setPosition([lng, lat]);
      this.callbacks.onZoneDraftGeometryChange?.({
        gcjLng: lng,
        gcjLat: lat,
        radius: Math.max(1, Math.round(radius)),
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
      if (!Number.isFinite(lng) || !Number.isFinite(lat) || !this.draftCircle) {
        return;
      }
      this.draftCircle.setCenter([lng, lat]);
      this.draftMarker?.setPosition([lng, lat]);
      emitGeometry();
    };
    this.draftMapClickHandler = onMapClick;
    map.on("click", onMapClick);

    if (typeof amap.CircleEditor === "function") {
      const editor = new amap.CircleEditor(map, circle);
      const handleMoveOrAdjust = () => emitGeometry();
      editor.on("move", handleMoveOrAdjust);
      editor.on("adjust", handleMoveOrAdjust);
      editor.on("end", handleMoveOrAdjust);
      this.draftEditorCleanup = [
        () => {
          editor.off("move", handleMoveOrAdjust);
          editor.off("adjust", handleMoveOrAdjust);
          editor.off("end", handleMoveOrAdjust);
        },
      ];
      this.circleEditor = editor;
      editor.open();
    }
  }

  private clearOverlays(): void {
    try {
      this.cluster?.setMap(null);
    } catch {
      // Ignore cluster removal errors when the map clears overlays.
    }
    this.cluster = null;
    this.clusterFitPoints = [];

    if (this.map && this.overlays.length > 0) {
      try {
        this.map.remove(this.overlays);
      } catch {
        // Ignore overlay removal errors if map is inactive.
      }
    }
    this.overlays = [];
    this.entityFitOverlays = [];
    this.zoneFitOverlays = [];
  }

  private createEntityMarker(
    entity: ParsedMapEntity,
    content: HTMLElement,
    zIndex: number,
    offset?: AMapPixel
  ): AMapMarker {
    const amap = this.amap!;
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
      this.callbacks.onSelectEntity?.(entity.entityId);
    });
    return marker;
  }

  private createCircleOverlay(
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
    const amap = this.amap!;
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
    if (!this.map || !this.amap) {
      return;
    }

    const { snapshot, activeTab, selectedEntityId, editingZoneEntityId, config, isDark } = params;
    const amap = this.amap;
    const map = this.map;

    this.clearOverlays();

    const selectedEntity = selectedEntityId ? snapshot.allById.get(selectedEntityId) ?? null : null;
    const nextOverlays: AMapOverlay[] = [];
    const entityFit: AMapOverlay[] = [];
    const zoneFit: AMapOverlay[] = [];
    const clusterTargets: ParsedMapEntity[] = [];

    // 1. Zone circles follow tab and selection rules.
    for (const zone of snapshot.zones) {
      if (!zone.hasLocation || zone.gcjLng === null || zone.gcjLat === null) {
        continue;
      }
      if (editingZoneEntityId && zone.entityId === editingZoneEntityId) {
        continue;
      }
      const isSelectedZone = zone.entityId === selectedEntityId;
      const isOccupiedBySelected = Boolean(
        selectedEntity && selectedEntity.currentZoneId === zone.entityId
      );
      const isHighlighted = isSelectedZone || isOccupiedBySelected;

      const shouldShowCircle =
        activeTab === "zones"
          ? !zone.passive || isSelectedZone
          : config.show_zone_radius || isHighlighted;

      if (shouldShowCircle) {
        const circle = this.createCircleOverlay([zone.gcjLng, zone.gcjLat], zone.radius, {
          strokeColor: zone.zoneColor,
          fillColor: zone.zoneColor,
          fillOpacity: isHighlighted ? 0.28 : activeTab === "zones" ? 0.14 : 0.12,
          strokeWeight: isHighlighted ? 3 : activeTab === "zones" ? 2 : 1.5,
          strokeOpacity: isHighlighted ? 0.92 : 0.6,
          zIndex: isHighlighted ? 25 : 10,
          extData: zone.entityId
        });
        nextOverlays.push(circle);
        zoneFit.push(circle);
      }
    }

    // 2. Selected entity GPS accuracy circle.
    if (
      selectedEntity
      && selectedEntity.domain !== "zone"
      && selectedEntity.hasLocation
      && selectedEntity.gcjLng !== null
      && selectedEntity.gcjLat !== null
      && selectedEntity.gpsAccuracy !== null
      && selectedEntity.gpsAccuracy > 0
    ) {
      const accuracyCircle = this.createCircleOverlay(
        [selectedEntity.gcjLng, selectedEntity.gcjLat],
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
      );
      nextOverlays.push(accuracyCircle);
    }

    // 3. Zone center badge markers (visible across tabs).
    for (const zone of snapshot.zones) {
      if (!zone.hasLocation || zone.gcjLng === null || zone.gcjLat === null) {
        continue;
      }
      if (editingZoneEntityId && zone.entityId === editingZoneEntityId) {
        continue;
      }
      const isSelected = zone.entityId === selectedEntityId;
      const zoneMarker = this.createEntityMarker(
        zone,
        buildZoneMarkerContent(zone, isSelected),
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
            this.callbacks.onSelectEntity
          );
          const stackMarker = new amap.Marker({
            position: [zone.gcjLng, zone.gcjLat],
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
              this.callbacks.onSelectEntity?.(first.entityId);
            }
          });
          nextOverlays.push(stackMarker);
          entityFit.push(stackMarker);
        }
      }
    }

    // 4. Markers for people and devices by active tab.
    const canCluster = Boolean(config.cluster_markers && typeof amap.MarkerCluster === "function");

    if (activeTab === "people") {
      const unzonedPeople = snapshot.people.filter(
        (person) => person.hasLocation && person.currentZoneId === null
      );
      for (const person of unzonedPeople) {
        if (canCluster) {
          clusterTargets.push(person);
        } else {
          const isSelected = person.entityId === selectedEntityId;
          const marker = this.createEntityMarker(
            person,
            buildPersonAvatarContent(person, isSelected, isDark),
            isSelected ? 140 : 100
          );
          nextOverlays.push(marker);
          entityFit.push(marker);
        }
      }
    } else if (activeTab === "devices") {
      for (const device of snapshot.devices) {
        if (!device.hasLocation) {
          continue;
        }
        if (canCluster) {
          clusterTargets.push(device);
        } else {
          const isSelected = device.entityId === selectedEntityId;
          const marker = this.createEntityMarker(
            device,
            buildDeviceMarkerContent(device, isSelected, isDark),
            isSelected ? 140 : 100
          );
          nextOverlays.push(marker);
          entityFit.push(marker);
        }
      }
      if (
        selectedEntity
        && selectedEntity.domain === "person"
        && selectedEntity.hasLocation
        && selectedEntity.gcjLng !== null
        && selectedEntity.gcjLat !== null
      ) {
        const marker = this.createEntityMarker(
          selectedEntity,
          buildPersonAvatarContent(selectedEntity, true, isDark),
          140
        );
        nextOverlays.push(marker);
        entityFit.push(marker);
      }
    } else if (activeTab === "zones") {
      if (
        selectedEntity
        && selectedEntity.domain !== "zone"
        && selectedEntity.hasLocation
        && selectedEntity.gcjLng !== null
        && selectedEntity.gcjLat !== null
      ) {
        const content =
          selectedEntity.domain === "person"
            ? buildPersonAvatarContent(selectedEntity, true, isDark)
            : buildDeviceMarkerContent(selectedEntity, true, isDark);
        const marker = this.createEntityMarker(selectedEntity, content, 140);
        nextOverlays.push(marker);
        entityFit.push(marker);
      }
    }

    if (nextOverlays.length > 0) {
      map.add(nextOverlays);
    }
    this.overlays = nextOverlays;
    this.entityFitOverlays = entityFit;
    this.zoneFitOverlays = zoneFit;

    // 5. Feed un-zoned clustered points through AMap.MarkerCluster without duplicate markers.
    if (canCluster && clusterTargets.length > 0 && amap.MarkerCluster) {
      const entityMap = new Map(clusterTargets.map((item) => [item.entityId, item]));
      const clusterData: AMapMarkerClusterDataItem[] = clusterTargets.map((entity) => ({
        lnglat: [entity.gcjLng!, entity.gcjLat!],
        entityId: entity.entityId
      }));

      this.clusterFitPoints = clusterTargets.map((entity) => [entity.gcjLng!, entity.gcjLat!]);
      this.cluster = new amap.MarkerCluster(map, clusterData, {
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
            this.callbacks.onSelectEntity?.(entity.entityId);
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
    if (!this.map) {
      return;
    }
    const avoid = computeFitViewAvoid({
      layoutMode: params.layoutMode,
      halfHeight: params.halfHeight,
      sidebarWidth: params.sidebarWidth,
      sidebarCollapsed: params.sidebarCollapsed
    });

    const makeClusterFitOverlays = (): AMapOverlay[] =>
      this.amap ? this.clusterFitPoints.map((position) => new this.amap!.Marker({ position })) : [];

    const targets: AMapOverlay[] = [];
    if (params.activeTab === "zones" || params.fitZones) {
      targets.push(...this.entityFitOverlays, ...makeClusterFitOverlays(), ...this.zoneFitOverlays);
    } else if (this.entityFitOverlays.length > 0 || this.clusterFitPoints.length > 0) {
      targets.push(...this.entityFitOverlays, ...makeClusterFitOverlays());
    } else {
      targets.push(...this.zoneFitOverlays);
    }

    if (targets.length === 0) {
      return;
    }

    this.map.setFitView(targets, Boolean(params.immediately), avoid, FOCUS_MAX_ZOOM);
  }

  focusEntity(entity: ParsedMapEntity, params: FocusEntityParams): boolean {
    if (!this.map || !entity.hasLocation || entity.gcjLng === null || entity.gcjLat === null) {
      return false;
    }

    const targetZoom = clampFocusZoom(params.zoom ?? entity.focusZoom);
    const viewportOffsets =
      params.viewportOffsets
      ?? computeViewportOffsetsForLayout({
        layoutMode: params.layoutMode,
        sheetVisibleHeight: params.sheetVisibleHeight,
        halfHeight: params.halfHeight,
        sidebarWidth: params.sidebarWidth,
        sidebarCollapsed: params.sidebarCollapsed
      });

    const compensatedCenter = computeCompensatedCenter(
      this.map,
      [entity.gcjLng, entity.gcjLat],
      targetZoom,
      viewportOffsets,
      this.amap?.Pixel
    );

    this.map.setZoomAndCenter(
      targetZoom,
      compensatedCenter,
      Boolean(params.immediately),
      params.durationMs ?? 350
    );
    return true;
  }

  private destroyInternal(bumpGeneration: boolean): void {
    if (bumpGeneration) {
      this.initGeneration += 1;
    }
    const cleanupList = this.cleanupHandles;
    this.cleanupHandles = [];

    if (this.map) {
      const layerOverlays = [this.satelliteLayer, this.roadNetLayer, this.trafficLayer].filter(
        (layer): layer is AMapTileLayer => layer !== null
      );
      if (layerOverlays.length > 0) {
        try {
          this.map.remove(layerOverlays);
        } catch {
          // Ignore tile layer removal errors during map removal.
        }
      }
    }

    this.trackLayer.clear(this.map);
    this.clearZoneDraft();

    destroyAmapInstance({
      map: this.map,
      lightHost: this.lightHost,
      overlays: this.overlays,
      cluster: this.cluster,
      circleEditor: this.circleEditor,
      cleanupListeners: cleanupList
    });

    this.map = null;
    this.amap = null;
    this.lightHost = null;
    this.overlays = [];
    this.entityFitOverlays = [];
    this.zoneFitOverlays = [];
    this.cluster = null;
    this.circleEditor = null;
    this.clusterFitPoints = [];
    this.satelliteLayer = null;
    this.roadNetLayer = null;
    this.trafficLayer = null;
    this.activeLayers = { satellite: false, road_net: false, traffic: false };
    this.currentStyle = null;
    this.desiredStyle = null;
    this.desiredLayers = null;
  }

  destroy(): void {
    this.destroyInternal(true);
  }
}

export { ICON_PATHS };
