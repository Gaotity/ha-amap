import { clamp } from "es-toolkit";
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
import {
  AmapTrackLayer,
  type PlaybackMarkerOptions,
  type TrackAnchorInput,
  type TrackRibbonState
} from "./track-layer";

const DEFAULT_CENTER: [number, number] = [116.397428, 39.90923];
const M_LAT = 111_320;

export function circlePixelRadius(lat: number, radiusMeters: number, zoom: number): number {
  const mPerPx = (156543.03392 * Math.max(0.15, Math.cos((lat * Math.PI) / 180))) / Math.pow(2, zoom);
  return radiusMeters / Math.max(0.01, mPerPx);
}

export function circleZoomFade(radiusPx: number): number {
  if (radiusPx <= 28) return 0;
  if (radiusPx >= 38) return 1;
  return (radiusPx - 28) / 10;
}

function offsetLngLat(lng: number, lat: number, radiusM: number, bearingRad: number): [number, number] {
  const mLng = M_LAT * Math.max(0.15, Math.cos((lat * Math.PI) / 180));
  return [
    lng + (radiusM * Math.sin(bearingRad)) / mLng,
    lat + (radiusM * Math.cos(bearingRad)) / M_LAT
  ];
}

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
  frameDtMs?: number;
  dynamicZoom?: number;
  trackSwapped?: boolean;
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
const mkFloatPx = (x: number, y: number): AMapPixel => ({ x, y, getX: () => x, getY: () => y });
const pxX = (p: AMapPixel): number => (typeof p.getX === "function" ? p.getX() : p.x);
const pxY = (p: AMapPixel): number => (typeof p.getY === "function" ? p.getY() : p.y);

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
  root.style.cssText = `${cssText};transform-origin:center center;transition:opacity 180ms ease,transform 180ms ease;`;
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
    item.style.transformOrigin = "bottom center";
    item.style.transition = "opacity 180ms ease,transform 180ms ease";
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      onSelectEntity?.(first.entityId);
    });
    return item;
  }

  const container = document.createElement("div");
  container.className = "ha-amap-zone-occupants";
  container.style.cssText = "display:inline-flex;align-items:center;transform-origin:bottom center;transition:opacity 180ms ease,transform 180ms ease;";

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
  bubble.style.cssText = `min-width:34px;height:34px;padding:0 8px;border-radius:17px;${FLEX_CTR}font-size:13px;font-weight:700;cursor:pointer;background:${isDark ? "#38bdf8" : "#0284c7"};color:#ffffff;border:1.5px solid rgba(255,255,255,0.85);box-shadow:0 2px 8px rgba(0,0,0,0.32);transform-origin:center center;transition:opacity 180ms ease,transform 180ms ease;`;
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
  private _zc: Array<{ circle: AMapCircle; lat: number; radius: number; fill: number; stroke: number; zFade: number; applied: number }> = [];
  private _zb: Array<[number, number]> = [];
  private _zbm: Array<{ el: HTMLElement; lng: number; lat: number; pri: number; sel: boolean; occStack: boolean; occ: boolean }> = [];
  private _mEls: Array<{ el: HTMLElement; lng: number; lat: number; kind: "zone" | "stack" | "entity"; zItem?: { occ: boolean }; sig: string }> = [];
  private _pmEl: { el: HTMLElement; lng: number; lat: number; sig: string } | null = null;
  private _pbOn = false;
  private _pbPt: [number, number] | null = null;
  private _cl: AMapMarkerCluster | null = null;
  private _cp: Array<[number, number]> = [];
  private _pm: AMapMarker | null = null;
  private _dk: string | null = null;
  private _dc: AMapCircle | null = null;
  private _dm: AMapMarker | null = null;
  private _drm: AMapMarker | null = null;
  private _dch: HTMLElement | null = null;
  private _drh: HTMLElement | null = null;
  private _drp: HTMLSpanElement | null = null;
  private _dbr = Math.PI / 2;
  private _ddk = true;
  private _dh: ((event?: unknown) => void) | null = null;
  private _de: Array<() => void> = [];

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
  private _fcRaw: [number, number] | null = null;
  private _fdRaw: [number, number] | null = null;
  private _fz: number | null = null;
  private _lsz = NaN;
  private _ft = 0;
  private _fs = false;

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

  setTrack(
    segments: TrackSegment[],
    anchors?: TrackAnchorInput[],
    isDark?: boolean,
    ribbon?: TrackRibbonState
  ): void {
    this._tl.setTrack(this._am, this._mp, segments, anchors, isDark, this._ck.onTrackAnchorClick, ribbon);
    this._tl.syncZoneClearance(this._mp, this._zb);
  }

  updateTrackStyles(segments: TrackSegment[], ribbon?: TrackRibbonState): void {
    this._tl.updateSegmentStyles(segments, ribbon);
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

  setPlaybackActive(playing: boolean): void {
    if (this._pbOn === playing) return;
    this._pbOn = playing;
    this._tl.setPlaybackActive(playing);
    this._syncOverlayFade();
  }

  setActiveTrackLeg(primaryLegIndex: number | null): void {
    this._tl.setActiveLeg(primaryLegIndex);
  }

  setPlaybackPoint(sample: PlaybackSample | null, options?: PlaybackMarkerOptions): void {
    this._pbPt = sample ? [sample.gcjLng, sample.gcjLat] : null;
    this._tl.setPlaybackSample(this._am, this._mp, sample, options);
    this._syncOverlayFade();
  }

  clearTrack(): void {
    this._pbOn = false;
    this._pbPt = null;
    this._tl.clear(this._mp);
    this.clearZoneDraft();
    this._syncOverlayFade();
  }

  setPickedPlace(place: { name: string; gcjLng: number; gcjLat: number } | null, isDark: boolean): void {
    if (this._pm && this._mp) {
      tryDo(() => this._mp!.remove(this._pm!));
    }
    this._pm = null;
    this._pmEl = null;
    if (!place || !this._mp || !this._am || !Number.isFinite(place.gcjLng) || !Number.isFinite(place.gcjLat)) {
      return;
    }
    const el = document.createElement("div");
    el.setAttribute("data-picked-place-marker", "true");
    el.title = place.name;
    const ring = isDark ? "rgba(6,182,212,0.34)" : "rgba(79,70,229,0.24)";
    el.style.cssText = `width:34px;height:34px;border-radius:11px;${FLEX_CTR}pointer-events:none;background:linear-gradient(135deg,#06b6d4,#4f46e5);border:2px solid #ffffff;box-shadow:0 0 0 4px ${ring},0 4px 14px rgba(0,0,0,0.38);transform-origin:center center;transition:opacity 180ms ease,transform 180ms ease;`;
    el.appendChild(createSvgElement(ICON_PATHS.pin, 18, "#ffffff"));
    const marker = new this._am.Marker({
      position: [place.gcjLng, place.gcjLat],
      content: el,
      anchor: "center",
      zIndex: 155,
      extData: "picked-place",
      title: place.name,
      clickable: false
    });
    this._mp.add(marker);
    this._pm = marker;
    this._pmEl = { el, lng: place.gcjLng, lat: place.gcjLat, sig: "" };
    this._syncOverlayFade();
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

      const handleZoomChange = () => {
        this._syncZoom(true);
      };

      const handleZoomEnd = () => {
        this._syncZoom(false);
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
      map.on("zoomchange", handleZoomChange);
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
          map.off("zoomchange", handleZoomChange);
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
      const s = this._drp.style;
      this._drp.textContent = `${Math.max(1, Math.round(radius))} m`;
      s.background = isDark ? "rgba(15,23,42,.92)" : "rgba(255,255,255,.96)";
      s.color = isDark ? "#f8fafc" : "#0f172a";
      s.border = `1px solid ${isDark ? "rgba(255,255,255,.16)" : "rgba(15,23,42,.14)"}`;
      s.boxShadow = `0 4px 12px ${isDark ? "rgba(0,0,0,.38)" : "rgba(15,23,42,.16)"}`;
      const right = Math.sin(this._dbr) >= -0.05;
      s.left = right ? "24px" : "auto";
      s.right = right ? "auto" : "24px";
    }
  }

  clearZoneDraft(): void {
    const cleanupList = this._de;
    this._de = [];
    cleanupList.forEach(tryDo);
    if (this._mp && this._dh) {
      tryDo(() => this._mp!.off("click", this._dh!));
    }
    this._dh = null;
    const toRemove = [this._dc, this._dm, this._drm].filter((x): x is AMapCircle | AMapMarker => x !== null);
    if (this._mp && toRemove.length) tryDo(() => this._mp!.remove(toRemove));
    this._dc = this._dm = this._drm = this._dch = this._drh = this._drp = this._dk = null;
    this._dbr = Math.PI / 2;
    this._ddk = true;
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

    if (this._dk === draft.sessionKey && this._dc && this._dm && this._drm) {
      const currentCenter = this._dc.getCenter();
      const moved =
        Math.abs(currentCenter.getLng() - draft.gcjLng) > 1e-7
        || Math.abs(currentCenter.getLat() - draft.gcjLat) > 1e-7;
      const resized = Math.abs(this._dc.getRadius() - draft.radius) >= 0.5;
      if (moved) {
        this._dc.setCenter([draft.gcjLng, draft.gcjLat]);
        this._dm.setPosition([draft.gcjLng, draft.gcjLat]);
      }
      if (resized) {
        this._dc.setRadius(draft.radius);
      }
      if (moved || resized) {
        this._drm.setPosition(offsetLngLat(draft.gcjLng, draft.gcjLat, draft.radius, this._dbr));
      }
      this._dc.setOptions(editStyle);
      this._dch?.replaceChildren(this._bDM(draft.icon, draft.zoneColor, draft.isHome));
      this._ddk = isDark;
      this._uDP(draft.radius, isDark, draft.zoneColor);
      return;
    }

    const amap = this._am;
    const map = this._mp;
    this.clearZoneDraft();
    this._dk = draft.sessionKey;
    const minR = draft.isHome ? 1 : 10;
    const circle = this._cC([draft.gcjLng, draft.gcjLat], draft.radius, { ...editStyle, zIndex: 160, extData: "zone:draft" });
    const mkEl = (kind: string, css: string) => {
      const e = document.createElement("div");
      e.setAttribute("data-circle-handle", kind);
      e.style.cssText = `${css};touch-action:none;user-select:none;`;
      return e;
    };
    const ch = mkEl("center", `width:34px;height:34px;border-radius:11px;cursor:grab;${FLEX_CTR}`);
    ch.appendChild(this._bDM(draft.icon, draft.zoneColor, draft.isHome));
    const rh = mkEl("radius", `width:18px;height:18px;border-radius:50%;background:#fff;border:3.5px solid ${draft.zoneColor};box-shadow:0 2px 8px rgba(0,0,0,.45);box-sizing:border-box;cursor:ew-resize;position:relative`);
    const pill = document.createElement("span");
    pill.setAttribute("data-zone-radius-pill", "");
    pill.style.cssText = "position:absolute;left:24px;top:50%;transform:translateY(-50%);pointer-events:none;white-space:nowrap;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.35";
    rh.appendChild(pill);
    const mkM = (position: [number, number], content: HTMLElement, zIndex: number, extData: string) =>
      new amap.Marker({ position, content, anchor: "center", zIndex, extData, clickable: true });
    const dm = mkM([draft.gcjLng, draft.gcjLat], ch, 165, "zone:draft-center");
    const drm = mkM(offsetLngLat(draft.gcjLng, draft.gcjLat, draft.radius, this._dbr), rh, 166, "zone:draft-radius");
    map.add([circle, dm, drm]);
    this._dc = circle;
    this._dm = dm;
    this._drm = drm;
    this._dch = ch;
    this._drh = rh;
    this._drp = pill;
    this._ddk = isDark;
    this._uDP(draft.radius, isDark, draft.zoneColor);

    const emit = (lng: number, lat: number, radius: number) => {
      if (Number.isFinite(lng) && Number.isFinite(lat) && Number.isFinite(radius)) {
        this._ck.onZoneDraftGeometryChange?.({ gcjLng: lng, gcjLat: lat, radius: Math.max(minR, Math.round(radius)) });
      }
    };
    const toLngLat = (cx: number, cy: number): [number, number] | null => {
      const rect = this._lh?.getBoundingClientRect();
      if (!rect) return null;
      const sx = cx - rect.left, sy = cy - rect.top;
      if (map.containerToLngLat) {
        const p = map.containerToLngLat(createMarkerPixel(amap, sx, sy));
        return [p.getLng(), p.getLat()];
      }
      const z = map.getZoom(), cp = map.lngLatToPixel(map.getCenter(), z);
      const p = map.pixelToLngLat(createMarkerPixel(amap, (cp.getX?.() ?? cp.x) + sx - rect.width * 0.5, (cp.getY?.() ?? cp.y) + sy - rect.height * 0.5), z);
      return [p.getLng(), p.getLat()];
    };
    let suppressClick = false;
    const stopEv = (ev: Event) => ev.stopPropagation();
    const blockEvs = ["mousedown", "touchstart", "click"] as const;
    const bindDrag = (el: HTMLElement, isRad: boolean) => {
      const onDown = (ev: PointerEvent) => {
        ev.stopPropagation();
        if (ev.pointerType === "mouse" && ev.button !== 0) return;
        ev.preventDefault();
        tryDo(() => el.setPointerCapture(ev.pointerId));
        map.setStatus?.({ dragEnable: false });
        let moved = false;
        const x0 = ev.clientX, y0 = ev.clientY;
        const onMove = (e: PointerEvent) => {
          if (e.pointerId !== ev.pointerId || !this._dc) return;
          if (Math.hypot(e.clientX - x0, e.clientY - y0) >= 2) moved = true;
          const pt = toLngLat(e.clientX, e.clientY);
          if (!pt) return;
          if (!isRad) {
            const r = Math.max(minR, Math.round(this._dc.getRadius()));
            this._dc.setCenter(pt);
            this._dm?.setPosition(pt);
            this._drm?.setPosition(offsetLngLat(pt[0], pt[1], r, this._dbr));
            emit(pt[0], pt[1], r);
          } else {
            const c = this._dc.getCenter(), cLng = c.getLng(), cLat = c.getLat();
            const d = haversineDistanceMeters(cLng, cLat, pt[0], pt[1]);
            const r = Math.max(minR, Math.min(50_000, Math.round(d)));
            if (d >= 4) this._dbr = Math.atan2((pt[0] - cLng) * M_LAT * Math.max(0.15, Math.cos((cLat * Math.PI) / 180)), (pt[1] - cLat) * M_LAT);
            this._dc.setRadius(r);
            this._drm?.setPosition(offsetLngLat(cLng, cLat, r, this._dbr));
            this._uDP(r, this._ddk);
            emit(cLng, cLat, r);
          }
        };
        const endDrag = (arm: boolean) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          const i = this._de.indexOf(abort);
          if (i >= 0) this._de.splice(i, 1);
          tryDo(() => el.releasePointerCapture(ev.pointerId));
          map.setStatus?.({ dragEnable: true });
          if (arm && moved) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
          }
        };
        const onUp = (e: PointerEvent) => { if (e.pointerId === ev.pointerId) endDrag(true); };
        const abort = () => endDrag(false);
        this._de.push(abort);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      };
      el.addEventListener("pointerdown", onDown);
      blockEvs.forEach((n) => el.addEventListener(n, stopEv));
      this._de.push(() => {
        el.removeEventListener("pointerdown", onDown);
        blockEvs.forEach((n) => el.removeEventListener(n, stopEv));
      });
    };
    bindDrag(ch, false);
    bindDrag(rh, true);
    const onMapClick = (event?: unknown) => {
      if (suppressClick || !this._dc) return;
      const ll = (event as { lnglat?: { getLng?: () => number; getLat?: () => number; lng?: number; lat?: number } | unknown[] })?.lnglat;
      const [lng, lat] = Array.isArray(ll) ? [Number(ll[0]), Number(ll[1])] : ll ? [ll.getLng?.() ?? Number(ll.lng), ll.getLat?.() ?? Number(ll.lat)] : [NaN, NaN];
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
      const r = Math.max(minR, Math.round(this._dc.getRadius()));
      this._dc.setCenter([lng, lat]);
      this._dm?.setPosition([lng, lat]);
      this._drm?.setPosition(offsetLngLat(lng, lat, r, this._dbr));
      emit(lng, lat, r);
    };
    this._dh = onMapClick;
    map.on("click", onMapClick);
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
    this._zc = [];
    this._zb = [];
    this._zbm = [];
    this._mEls = [];
  }

  private _syncOverlayFade(): void {
    const pbFactor = this._pbOn ? 0.28 : this._pbPt ? 0.58 : 1;
    for (const entry of this._zc) {
      const eff = Math.round(entry.zFade * pbFactor * 1000) / 1000;
      if (Math.abs(eff - entry.applied) >= 0.004) {
        entry.applied = eff;
        entry.circle.setOptions?.({
          fillOpacity: Number((entry.fill * eff).toFixed(4)),
          strokeOpacity: Number((entry.stroke * eff).toFixed(4))
        });
      }
    }

    const map = this._mp;
    const hasCtn = Boolean(map && typeof map.lngLatToContainer === "function");
    const hasPx = Boolean(map && typeof map.lngLatToPixel === "function");
    const zoom = map?.getZoom();
    let proj: ((lng: number, lat: number) => [number, number]) | null = null;
    let pbPx: [number, number] | null = null;
    if (map && this._pbPt && (hasCtn || (hasPx && typeof zoom === "number" && Number.isFinite(zoom)))) {
      if (hasCtn) {
        proj = (lng, lat) => {
          const p = map.lngLatToContainer!([lng, lat]);
          return [pxX(p), pxY(p)];
        };
      } else {
        const sz = map.getSize?.();
        const w = sz ? Math.max(1, sz.getWidth?.() ?? sz.width) : 0;
        const h = sz ? Math.max(1, sz.getHeight?.() ?? sz.height) : 0;
        const cPx = map.lngLatToPixel(map.getCenter(), zoom!);
        const cx = pxX(cPx);
        const cy = pxY(cPx);
        proj = (lng, lat) => {
          const p = map.lngLatToPixel([lng, lat], zoom!);
          return [w * 0.5 + pxX(p) - cx, h * 0.5 + pxY(p) - cy];
        };
      }
      pbPx = proj(this._pbPt[0], this._pbPt[1]);
    }

    const applyMarkerFade = (
      item: { el: HTMLElement; lng: number; lat: number; sig: string },
      kind: "zone" | "stack" | "entity",
      occluded: boolean,
      forceNoPointer = false
    ) => {
      let op = "1";
      let tr = "";
      let pe = forceNoPointer ? "none" : "auto";
      let dim = "";
      if (occluded) {
        op = "0";
        pe = "none";
      } else if (this._pbOn) {
        const d = pbPx && proj
          ? (() => {
              const mp = proj(item.lng, item.lat);
              return Math.hypot(mp[0] - pbPx[0], mp[1] - pbPx[1]);
            })()
          : Infinity;
        const near = d < 56;
        op = near ? "0.06" : kind === "zone" ? "0.18" : "0.12";
        tr = near ? "scale(0.7)" : kind === "zone" ? "scale(0.76)" : "scale(0.72)";
        pe = "none";
        dim = "playing";
      } else if (this._pbPt !== null) {
        const d = pbPx && proj
          ? (() => {
              const mp = proj(item.lng, item.lat);
              return Math.hypot(mp[0] - pbPx[0], mp[1] - pbPx[1]);
            })()
          : Infinity;
        const near = d < 46;
        op = near ? "0.14" : kind === "zone" ? "0.58" : "0.42";
        tr = near ? "scale(0.76)" : "scale(0.88)";
        pe = near || forceNoPointer ? "none" : "auto";
        dim = near ? "near" : "paused";
      }
      const sig = `${op}|${tr}|${pe}|${dim}`;
      if (item.sig === sig) {
        return;
      }
      item.sig = sig;
      item.el.style.opacity = op;
      item.el.style.transform = tr;
      item.el.style.pointerEvents = pe;
      if (dim) {
        item.el.setAttribute("data-playback-dimmed", dim);
      } else {
        item.el.removeAttribute("data-playback-dimmed");
      }
    };

    for (const item of this._mEls) {
      applyMarkerFade(item, item.kind, Boolean(item.zItem?.occ));
    }
    if (this._pmEl) {
      applyMarkerFade(this._pmEl, "entity", false, true);
    }
  }

  private _syncZoom(throttle = false): void {
    const map = this._mp;
    const zoom = map?.getZoom();
    if (!map || typeof zoom !== "number" || !Number.isFinite(zoom)) {
      return;
    }
    // Skip expensive collision checks during tiny sub-step playback zoom updates.
    if (throttle && this._pbOn && Number.isFinite(this._lsz) && Math.abs(zoom - this._lsz) < 0.04) {
      return;
    }
    this._lsz = zoom;
    for (const entry of this._zc) {
      entry.zFade = Math.round(circleZoomFade(circlePixelRadius(entry.lat, entry.radius, zoom)) * 1000) / 1000;
    }
    const hasCtn = typeof map.lngLatToContainer === "function";
    const hasPx = typeof map.lngLatToPixel === "function";
    if (this._zbm.length > 0 && (hasCtn || hasPx)) {
      const proj = (lng: number, lat: number): [number, number] => {
        const p = hasCtn ? map.lngLatToContainer!([lng, lat]) : map.lngLatToPixel([lng, lat], zoom);
        return [pxX(p), pxY(p)];
      };
      const pts = this._zbm.map((item) => proj(item.lng, item.lat));
      const order = this._zbm.map((_, idx) => idx);
      order.sort((a, b) => this._zbm[b]!.pri - this._zbm[a]!.pri || a - b);
      const accepted: Array<[number, number]> = [];
      const visibleCenters: Array<[number, number]> = [];
      for (const idx of order) {
        const item = this._zbm[idx]!;
        const [x, y] = pts[idx]!;
        // Keep 34 px center clearance (32 px badge plus 2 px gap).
        const collided = !item.sel && accepted.some(([ax, ay]) => Math.hypot(x - ax, y - ay) < 34);
        if (collided !== item.occ) {
          item.occ = collided;
          if (collided) {
            item.el.setAttribute("data-zone-occluded", "true");
          } else {
            item.el.removeAttribute("data-zone-occluded");
          }
        }
        if (!collided) {
          accepted.push([x, y]);
          // Reserve space above occupied zones for the person stack.
          if (item.occStack) {
            accepted.push([x, y - 34]);
          }
          visibleCenters.push([item.lng, item.lat]);
        }
      }
      this._zb = visibleCenters;
    }
    this._syncOverlayFade();
    this._tl.syncZoneClearance(map, this._zb);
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
        const fill = isHighlighted ? (isDark ? 0.16 : 0.14) : (isDark ? 0.09 : 0.10);
        const stroke = isHighlighted ? 0.88 : (isDark ? 0.56 : 0.50);
        const circle = this._cC([zone.gcjLng!, zone.gcjLat!], zone.radius, {
          strokeColor: zone.zoneColor,
          fillColor: zone.zoneColor,
          fillOpacity: fill,
          strokeWeight: isHighlighted ? 2 : 1.5,
          strokeOpacity: stroke,
          zIndex: isHighlighted ? 25 : 10,
          extData: zone.entityId
        });
        nextOverlays.push(circle);
        zoneFit.push(circle);
        this._zc.push({ circle, lat: zone.gcjLat!, radius: zone.radius, fill, stroke, zFade: 1, applied: 1 });
      }
    }

    // 2. Selected entity GPS accuracy circle.
    if (
      isLoc(selectedEntity)
      && selectedEntity.domain !== "zone"
      && selectedEntity.gpsAccuracy !== null
      && selectedEntity.gpsAccuracy > 0
    ) {
      const accCircle = this._cC(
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
      );
      nextOverlays.push(accCircle);
      this._zc.push({ circle: accCircle, lat: selectedEntity.gcjLat!, radius: selectedEntity.gpsAccuracy, fill: 0.12, stroke: 0.75, zFade: 1, applied: 1 });
    }

    // 3. Zone center badge markers (visible across tabs).
    for (const zone of snapshot.zones) {
      if (!isLoc(zone) || (editingZoneEntityId && zone.entityId === editingZoneEntityId)) continue;
      const isSelected = zone.entityId === selectedEntityId;
      const locatedOccupants =
        activeTab === "people" && zone.occupants.length > 0
          ? zone.occupants.filter((person) => person.hasLocation)
          : [];
      const hasOccupantStack = locatedOccupants.length > 0;
      const pri = isSelected
        ? 4
        : zone.entityId === "zone.home"
          ? 3
          : zone.occupants.length > 0
            ? 2
            : !zone.passive
              ? 1
              : 0;
      const contentEl = buildZoneMarkerContent(zone, isSelected, isDark);
      const zoneMarker = this._cM(
        zone,
        contentEl,
        isSelected ? 125 : 96
      );
      nextOverlays.push(zoneMarker);
      zoneFit.push(zoneMarker);
      this._zb.push([zone.gcjLng!, zone.gcjLat!]);
      const zItem = {
        el: contentEl,
        lng: zone.gcjLng!,
        lat: zone.gcjLat!,
        pri,
        sel: isSelected,
        occStack: hasOccupantStack,
        occ: false
      };
      this._zbm.push(zItem);
      this._mEls.push({
        el: contentEl,
        lng: zone.gcjLng!,
        lat: zone.gcjLat!,
        kind: "zone",
        zItem,
        sig: ""
      });

      // Stack occupants above the zone badge on the people tab.
      if (hasOccupantStack) {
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
        this._mEls.push({
          el: stackContent,
          lng: zone.gcjLng!,
          lat: zone.gcjLat!,
          kind: "stack",
          zItem,
          sig: ""
        });
      }
    }

    // 4. Markers for people and devices by active tab.
    const canCluster = Boolean(config.cluster_markers && typeof amap.MarkerCluster === "function");

    const addEl = (e: ParsedMapEntity, c: HTMLElement, z = 140) => {
      const m = this._cM(e, c, z);
      nextOverlays.push(m);
      entityFit.push(m);
      this._mEls.push({ el: c, lng: e.gcjLng!, lat: e.gcjLat!, kind: "entity", sig: "" });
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
          this._mEls.push({ el: content, lng: entity.gcjLng!, lat: entity.gcjLat!, kind: "entity", sig: "" });
          if (this._pbOn || this._pbPt !== null) this._syncOverlayFade();
        },
        renderClusterMarker: (context) => {
          const bubble = buildClusterBubbleContent(context.count, isDark);
          const pos = context.marker.getPosition();
          bubble.addEventListener("click", (event) => {
            event.stopPropagation();
            const targetPos = context.marker.getPosition();
            const nextZoom = Math.min(FOCUS_MAX_ZOOM, map.getZoom() + 2);
            map.setZoomAndCenter(nextZoom, targetPos, false, 250);
          });
          context.marker.setContent(bubble);
          this._mEls.push({ el: bubble, lng: pos.getLng(), lat: pos.getLat(), kind: "entity", sig: "" });
          if (this._pbOn || this._pbPt !== null) this._syncOverlayFade();
        }
      });
    }

    this._syncZoom(false);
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

  focusPoint(lng: number, lat: number, zoom: number, params: FocusEntityParams): boolean {
    if (!this._mp || !Number.isFinite(lng) || !Number.isFinite(lat)) return false;

    const targetZoom = clampFocusZoom(zoom);
    const compensatedCenter = computeCompensatedCenter(
      this._mp,
      [lng, lat],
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
    preserveZoom = false,
    initialDynamicZoom?: number
  ): number {
    const hasDyn = typeof initialDynamicZoom === "number" && Number.isFinite(initialDynamicZoom);
    if (!this._mp) {
      return preserveZoom ? (params.zoom ?? 12) : hasDyn ? initialDynamicZoom : computePlaybackCruiseZoom(points, params.zoom ?? 12);
    }
    const currentZoom = this._mp.getZoom();
    const cruiseZoom = preserveZoom && Number.isFinite(currentZoom)
      ? currentZoom
      : hasDyn
        ? initialDynamicZoom
        : computePlaybackCruiseZoom(points, currentZoom);
    const compensated = computeCompensatedCenter(
      this._mp,
      initialSample,
      cruiseZoom,
      this._off(params),
      this._am?.Pixel
    );
    const cPx = this._mp.lngLatToPixel(this._mp.getCenter(), cruiseZoom);
    const tPx = this._mp.lngLatToPixel(compensated, cruiseZoom);
    const distPx = Math.hypot(pxX(tPx) - pxX(cPx), pxY(tPx) - pxY(cPx));
    this._mp.setZoomAndCenter(cruiseZoom, compensated, false, 420);
    this._lp = Date.now();
    this._fcRaw = null;
    this._fdRaw = null;
    this._fz = cruiseZoom;
    this._ft = 0;
    this._fs = Boolean(preserveZoom && Math.abs(cruiseZoom - currentZoom) <= 0.05 && distPx <= 24);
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
      if (!this._fs && now - this._lp < 430) {
        this._fcRaw = null;
        this._fdRaw = null;
        this._fz = activeZoom;
        this._ft = now;
        return false;
      }
      const dt = Math.min(80, Math.max(1, params.frameDtMs ?? (this._ft ? now - this._ft : 16)));
      let nextZoom = activeZoom;
      if (typeof params.dynamicZoom === "number" && Number.isFinite(params.dynamicZoom)) {
        const curZ = this._fz ?? activeZoom;
        const dz = params.dynamicZoom - curZ;
        if (Math.abs(dz) <= 0.0025 && Math.abs(params.dynamicZoom - zoom) <= 0.003) {
          nextZoom = zoom;
          this._fz = params.dynamicZoom;
        } else {
          const tau = dz < 0 ? 900 : 1350;
          const rawStep = dz * (1 - Math.exp(-dt / tau));
          const maxStep = 0.65 * (dt / 1000);
          nextZoom = curZ + clamp(rawStep, -maxStep, maxStep);
          this._fz = nextZoom;
        }
      } else {
        this._fz = nextZoom;
      }
      const wLa = lookAhead ? 0.25 * Math.max(0, Math.min(1, 1 - Math.max(0, nextZoom - 15) / 1.2)) : 0;
      const wPt = 1 - wLa;
      const la = lookAhead ?? point;
      const target: [number, number] = [point[0] * wPt + la[0] * wLa, point[1] * wPt + la[1] * wLa];
      const offsets = this._off(params);
      const dx = (Math.max(0, offsets.left ?? 0) - Math.max(0, offsets.right ?? 0)) * 0.5;
      const dy = (Math.max(0, offsets.top ?? 0) - Math.max(0, offsets.bottom ?? 0)) * 0.5;
      const pxScale = (z: number): [number, number] => {
        if (dx === 0 && dy === 0) return [0, 0];
        const refPx = map.lngLatToPixel(map.getCenter(), z);
        const rx = pxX(refPx);
        const ry = pxY(refPx);
        const pPlus = map.pixelToLngLat(mkFloatPx(rx + 64, ry + 64), z);
        const pMinus = map.pixelToLngLat(mkFloatPx(rx - 64, ry - 64), z);
        return [(pPlus.getLng() - pMinus.getLng()) / 128, (pPlus.getLat() - pMinus.getLat()) / 128];
      };
      // Filter center motion in uncompensated coordinates so zoom changes do not drift under viewport offsets.
      let curRaw = this._fcRaw;
      if (!curRaw || this._ft === 0 || now - this._ft > 250) {
        const mc = map.getCenter();
        const scCur = pxScale(activeZoom);
        curRaw = [mc.getLng() + dx * scCur[0], mc.getLat() + dy * scCur[1]];
        this._fdRaw = [target[0], target[1]];
      }
      const prevD = this._fdRaw ?? [target[0], target[1]];
      const ddLng = target[0] - prevD[0];
      const ddLat = target[1] - prevD[1];
      this._fdRaw = [target[0], target[1]];
      const jump = Boolean(params.trackSwapped) || Math.hypot(ddLng, ddLat) >= 0.0025;
      const predLng = jump ? curRaw[0] : curRaw[0] + ddLng;
      const predLat = jump ? curRaw[1] : curRaw[1] + ddLat;
      this._ft = now;
      const a = 1 - Math.exp(-dt / 140);
      const nextRaw: [number, number] = [predLng + (target[0] - predLng) * a, predLat + (target[1] - predLat) * a];
      this._fcRaw = nextRaw;
      const scNext = pxScale(nextZoom);
      const nextComp: [number, number] = [nextRaw[0] - dx * scNext[0], nextRaw[1] - dy * scNext[1]];
      if (typeof map.setCenter === "function" && Math.abs(zoom - nextZoom) < 1e-3) {
        map.setCenter(nextComp, true, 0);
      } else {
        map.setZoomAndCenter(nextZoom, nextComp, true, 0);
      }
      return true;
    }
    // Project relative to the current center so world and container pixels match.
    const ptPx = map.lngLatToPixel(point, activeZoom);
    const cPx = map.lngLatToPixel(map.getCenter(), activeZoom);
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
    this.setPickedPlace(null, true);

    destroyAmapInstance({
      map: this._mp,
      lightHost: this._lh,
      overlays: this._ov,
      cluster: this._cl,
      cleanupListeners: cleanupList
    });

    this._mp = null;
    this._am = null;
    this._lh = null;
    this._ov = [];
    this._ef = [];
    this._zf = [];
    this._zc = [];
    this._zb = [];
    this._zbm = [];
    this._mEls = [];
    this._pmEl = null;
    this._pbOn = false;
    this._pbPt = null;
    this._cl = null;
    this._cp = [];
    this._sl = null;
    this._rl = null;
    this._tr = null;
    this._al = { satellite: false, road_net: false, traffic: false };
    this._cs = null;
    this._ns = null;
    this._nl = null;
    this._lp = 0;
    this._fcRaw = null;
    this._fdRaw = null;
    this._fz = null;
    this._lsz = NaN;
    this._ft = 0;
    this._fs = false;
  }

  destroy(): void {
    this._dI(true);
  }
}

export { ICON_PATHS };
